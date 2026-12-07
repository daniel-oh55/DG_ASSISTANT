// 로그인 API 회귀 테스트 — DB(Supabase)를 가짜로 바꿔 끼워 일시 오류 상황을 재현한다.
//   실행: node scripts/test-auth-login.js   (실제 DB·환경변수 불필요, 아무것도 바꾸지 않음)
//
// 확인하는 것
//   · DB 조회가 순간적으로 실패해도 다시 시도해 로그인된다
//   · 비밀번호가 맞으면 접속 기록 저장이 실패해도 로그인된다
//   · 복사해 붙인 비밀번호 앞뒤 빈칸은 무시된다(틀린 비밀번호는 여전히 거부)
//   · 잠금 안내에 남은 시간이 나온다 / 승인 대기 안내 / 다른 사이트에서 온 요청 거부
'use strict';
const path = require('path');
process.env.AUTH_SECRET = process.env.AUTH_SECRET || 'test-secret-test-secret-test-secret';

// ── 가짜 DB ──────────────────────────────────────────────────────
const db = { rows: [], readFails: [], updateFails: [], reads: 0, updates: [] };
const fakeSupabase = {
  from() {
    return {
      select() {
        return {
          eq(col, val) {
            return {
              async maybeSingle() {
                db.reads++;
                if (db.readFails.length) return { data: null, error: db.readFails.shift() };
                return { data: db.rows.find(r => String(r[col]) === String(val)) || null, error: null };
              }
            };
          }
        };
      },
      update(patch) {
        return {
          async eq(col, val) {
            if (db.updateFails.length) {
              const e = db.updateFails[0];
              if (!e.sticky) db.updateFails.shift();
              return { error: e };
            }
            const r = db.rows.find(x => String(x[col]) === String(val));
            if (r) Object.assign(r, patch);
            db.updates.push(patch);
            return { error: null };
          }
        };
      }
    };
  }
};
const inject = (file, exportsObj) => {
  const p = require.resolve(path.join(__dirname, '..', 'api', file));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
};
inject('_supabase.js', { supabaseAdmin: fakeSupabase });
inject('_mail.js', { mailConfigured: () => false, sendMail: async () => {} });

const A = require('../api/_auth');
const handler = require('../api/auth');

const HOST = 'dg.example.test';
async function call(body, headers) {
  const req = {
    method: 'POST', query: {}, body,
    headers: Object.assign({ host: HOST, origin: 'https://' + HOST, 'x-forwarded-proto': 'https' }, headers || {})
  };
  Object.keys(req.headers).forEach(k => { if (req.headers[k] === undefined) delete req.headers[k]; });
  const out = { status: 0, json: null, cookie: null };
  const res = {
    setHeader(k, v) { if (String(k).toLowerCase() === 'set-cookie') out.cookie = v; },
    status(c) { out.status = c; return res; },
    json(o) { out.json = o; return res; }
  };
  await handler(req, res);
  return out;
}

let failed = 0, n = 0;
function check(name, cond, detail) {
  n++;
  if (cond) console.log('  ok   ' + name);
  else { failed++; console.log('  FAIL ' + name + (detail ? '  → ' + detail : '')); }
}
const netErr = () => ({ message: 'TypeError: fetch failed', details: '', hint: '', code: '' });

(async () => {
  const PW = 'Correct-Horse-9';
  const hash = await A.hashPassword(PW);
  const reset = (over) => {
    db.rows = [Object.assign({
      id: 'Tester', id_lower: 'tester', company: 'OPS', name: '테스터', email: 't@example.test',
      role: 'general', status: 'approved', pwd_hash: hash, fail_count: 0, locked_until: null,
      login_total: 3, created_at: '2026-01-01T00:00:00Z'
    }, over || {})];
    db.readFails = []; db.updateFails = []; db.reads = 0; db.updates = [];
  };
  const login = (pw, headers, id) => call({ action: 'login', id: id || 'tester', password: pw }, headers);
  const errSilence = console.error; console.error = () => {};   // 의도한 오류 로그는 숨김

  let r;
  reset(); r = await login(PW);
  check('정상 로그인 → 200 + 세션 쿠키', r.status === 200 && r.json.ok && /dg_session=/.test(r.cookie || ''), JSON.stringify(r));
  check('접속 횟수 기록됨', db.rows[0].login_total === 4);

  reset(); db.readFails = [netErr(), netErr()]; r = await login(PW);
  check('DB 조회 2번 순간 실패 → 다시 시도해 로그인 성공', r.status === 200 && db.reads === 3, 'status=' + r.status + ' reads=' + db.reads);

  reset(); db.readFails = [netErr(), netErr(), netErr()]; r = await login(PW);
  check('DB 조회 3번 연속 실패 → 500 + 우리말 안내', r.status === 500 && /잠시 후 다시/.test(r.json.message), JSON.stringify(r.json));

  reset(); db.readFails = [{ message: 'column does not exist', code: '42703' }]; r = await login(PW);
  check('일시 오류가 아닌 DB 오류는 다시 시도하지 않음', r.status === 500 && db.reads === 1, 'reads=' + db.reads);

  reset(); db.updateFails = [Object.assign(netErr(), { sticky: true })]; r = await login(PW);
  check('비밀번호 맞음 + 접속 기록 저장 계속 실패 → 그래도 로그인', r.status === 200 && /dg_session=/.test(r.cookie || ''), JSON.stringify(r.json));

  reset(); r = await login('  ' + PW + ' \n');
  check('붙여넣은 비밀번호 앞뒤 빈칸 → 로그인', r.status === 200, JSON.stringify(r.json));

  reset(); r = await login(PW + 'x ');
  check('틀린 비밀번호(빈칸 포함) → 401', r.status === 401 && !r.cookie);
  check('실패 횟수 1 증가', db.rows[0].fail_count === 1, 'fail_count=' + db.rows[0].fail_count);

  reset({ fail_count: 4 }); r = await login('wrong-password');
  check('5번째 실패 → 잠금 설정', r.status === 401 && !!db.rows[0].locked_until);
  r = await login(PW);
  check('잠금 중 → 429 + 남은 시간(분) 안내', r.status === 429 && /약 \d+분/.test(r.json.message), JSON.stringify(r.json));

  reset({ status: 'pending' }); r = await login(PW);
  check('승인 대기 계정 → 403 안내', r.status === 403 && /승인/.test(r.json.message));

  reset(); r = await login(PW, null, 'nobody');
  check('없는 ID → 401', r.status === 401);

  reset(); r = await login(PW, { origin: 'https://evil.example' });
  check('다른 사이트에서 온 요청 → 403', r.status === 403 && /새로고침/.test(r.json.message), JSON.stringify(r.json));
  reset(); r = await login(PW, { origin: 'null' });
  check("Origin 'null' 만 → 403", r.status === 403);
  reset(); r = await login(PW, { origin: 'null', 'sec-fetch-site': 'same-origin' });
  check("Origin 'null' + 브라우저가 같은 사이트라고 표시 → 로그인", r.status === 200, JSON.stringify(r.json));
  reset(); r = await login(PW, { origin: 'null', 'sec-fetch-site': 'cross-site' });
  check("Origin 'null' + 다른 사이트 → 403", r.status === 403);
  reset(); r = await login(PW, { origin: undefined });
  check('Origin 없음(같은 사이트 요청) → 로그인', r.status === 200);

  console.error = errSilence;
  console.log('\n' + (n - failed) + '/' + n + ' passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.log('TEST CRASH', e); process.exit(2); });
