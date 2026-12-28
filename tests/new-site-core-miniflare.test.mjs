import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createHash, webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const CORE_NAME = "legacy-core";
const EDGE_NAME = "fixture-edge";
const VOX_SECRET = "fixture-vox-secret-with-sufficient-entropy";
const VOX_AGENT = "fixture-agent";
const ANALYTICS_KEY = "a".repeat(64);

function bundleModules() {
  const entry = fileURLToPath(new URL("../dist/server/index.js", import.meta.url));
  const files = [];
  const visit = (directory) => {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, item.name);
      if (item.isDirectory()) visit(path);
      else if (item.isFile() && path.endsWith(".js")) files.push(path);
    }
  };
  visit(dirname(entry));
  return [entry, ...files.filter((path) => path !== entry)].map((path) => ({
    type: "ESModule",
    path,
  }));
}

async function createFixture() {
  const mf = new Miniflare({
    compatibilityDate: "2026-05-22",
    compatibilityFlags: ["nodejs_compat"],
    workers: [
      {
        name: CORE_NAME,
        compatibilityDate: "2026-05-22",
        compatibilityFlags: ["nodejs_compat"],
        modules: bundleModules(),
        d1Databases: ["DB"],
        r2Buckets: ["MARKETING_PHOTOS"],
        queueProducers: { MARKETING_JOBS: "fixture-marketing-jobs" },
        bindings: {
          NEW_CORE_ENABLED: "true",
          ANALYTICS_OPERATIONS_KEY_HASH: createHash("sha256").update(ANALYTICS_KEY).digest("hex"),
          NEW_SITE_VOX_PROCESSING_ENABLED: "true",
          VOX_WEBHOOK_ENABLED: "true",
          LEGACY_VOX_PUBLIC_ENABLED: "true",
          VOX_WEBHOOK_SECRET: VOX_SECRET,
          VOX_AGENT_ID: VOX_AGENT,
          VOX_INBOUND_NUMBER: "07079175281",
          RATE_LIMIT_SECRET: "fixture-rate-limit-secret-with-sufficient-entropy",
          REQUEST_LOOKUP_SECRET: "fixture-request-lookup-secret-with-sufficient-entropy",
          ADMIN_SESSION_SECRET: "fixture-admin-session-secret-with-sufficient-entropy",
          NEXT_PUBLIC_NAVER_BLOG_ID: "combaksa_repair",
          TELEGRAM_NOTIFICATION_ENABLED: "false",
          PUBLIC_BASE_URL: "https://legacy.example.test",
          NEW_SITE_PUBLIC_BASE_URL: "https://new.example.test",
        },
      },
      {
        name: EDGE_NAME,
        compatibilityDate: "2026-05-22",
        compatibilityFlags: ["nodejs_compat"],
        modules: true,
        script: `export default {
          async fetch(request, env) {
            const incoming = new URL(request.url);
            const headers = new Headers(request.headers);
            headers.set("cf-connecting-ip", "192.0.2.44");
            return env.CORE_SERVICE.fetch(new Request(
              "https://new-site-core.internal" + incoming.pathname + incoming.search,
              { method: request.method, headers, body: request.body }
            ));
          }
        }`,
        serviceBindings: {
          CORE_SERVICE: { name: CORE_NAME, entrypoint: "NewSiteCore" },
        },
      },
    ],
  });
  const db = await mf.getD1Database("DB", CORE_NAME);
  const directory = new URL("../drizzle/", import.meta.url);
  for (const name of readdirSync(directory).filter((name) => /^\d+.*\.sql$/.test(name)).sort()) {
    const statements = readFileSync(new URL(name, directory), "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter(Boolean);
    for (const statement of statements) await db.prepare(statement).run();
  }
  const edge = await mf.getWorker(EDGE_NAME);
  const core = await mf.getWorker(CORE_NAME);
  return { mf, db, edge, core };
}

function requestBody(overrides = {}) {
  return {
    phone: "01012345678",
    address1: "서울특별시 중구 세종대로 1",
    address2: "가상 테스트 주소",
    deviceType: "desktop",
    symptom: "가상 부팅 불량 테스트",
    description: "실제 고객 데이터가 아닌 통합 테스트입니다.",
    ...overrides,
  };
}

async function post(edge, path, body, key) {
  const headers = { "content-type": "application/json" };
  if (key) headers["idempotency-key"] = key;
  return edge.fetch(`https://fixture.test${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function encodedPassword(password) {
  const salt = new Uint8Array(16);
  salt.fill(7);
  const key = await webcrypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = new Uint8Array(await webcrypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" },
    key,
    256,
  ));
  return `pbkdf2-sha256$v=1$i=100000$${Buffer.from(salt).toString("base64")}$${Buffer.from(bits).toString("base64")}`;
}

async function insertAdmin(db, {
  id,
  loginName,
  displayName,
  role,
  password,
}) {
  const now = "2026-09-09T00:00:00.000Z";
  await db.prepare(`INSERT INTO admins (
    id, login_name, password_hash, display_name, phone, role, created_by,
    slot_serial_no, is_active, session_version, password_changed_at,
    last_login_at, created_at, updated_at
  ) VALUES (?, ?, ?, ?, '', ?, NULL, NULL, 1, 1, ?, NULL, ?, ?)`)
    .bind(id, loginName, await encodedPassword(password), displayName, role, now, now, now)
    .run();
}

async function adminCookie(edge, loginName, password) {
  const response = await post(edge, "/v1/admin/session", { loginName, password });
  assert.equal(response.status, 200);
  const setCookie = response.headers.get("set-cookie");
  assert.ok(setCookie);
  return setCookie.split(";", 1)[0];
}

function multipartBody(fields, file) {
  const boundary = "----combaksa-fixture-boundary";
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
    ));
  }
  if (file) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="photos"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`,
    ));
    parts.push(Buffer.from(file.bytes));
    parts.push(Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  const body = Buffer.concat(parts);
  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

test("settlements reuse request provenance and apply site/receipt filters to scoped rows and totals", async () => {
  const { mf, db, edge } = await createFixture();
  try {
    for (const [id, role] of [["settlement-owner", "OWNER"], ["settlement-staff", "STAFF"]]) {
      await insertAdmin(db, { id, loginName: id, displayName: `가상 ${role}`, role, password: "fixture-password-123" });
    }
    const ownerCookie = await adminCookie(edge, "settlement-owner", "fixture-password-123");
    const staffCookie = await adminCookie(edge, "settlement-staff", "fixture-password-123");
    const now = "2026-10-07T00:00:00.000Z";
    const fixtures = [
      ["new-online-1", "new", "온라인접수", "settlement-staff", 100, "ONSITE_COMPLETED"],
      ["new-online-2", "new", "온라인접수", "settlement-owner", 200, "COMPANY_UNPAID"],
      ["new-call", "new", "콜센터접수", "settlement-staff", 400, "ONSITE_COMPLETED"],
      ["legacy-online", "legacy", "온라인접수", "settlement-staff", 800, "ONSITE_COMPLETED"],
      ["unknown-other", "unknown", "기타접수", null, 1600, "ONSITE_COMPLETED"],
    ];
    for (const [id, site, receipt, assignee, amount, status] of fixtures) {
      await db.prepare(`INSERT INTO service_requests
        (id, public_id, phone, name, postal_code, address1, address2, region_public,
         device_type, symptom, description, visibility, status, notification_status,
         privacy_consent_version, privacy_consented_at, source_site, source_channel, created_at, updated_at)
        VALUES (?, ?, '010-0000-0000', '가상 신청자', '', '가상 주소', '', '가상 지역',
                'desktop', '가상 증상', '가상 테스트', 'PRIVATE', ?, 'DISABLED',
                'fixture-v1', '2026-10-07', ?, 'WEB', ?, ?)`)
        .bind(id, `R-${id}`, status, site, now, now).run();
      await db.prepare("INSERT INTO request_serials (request_id) VALUES (?)").bind(id).run();
      await db.prepare(`INSERT INTO request_operations
        (request_id, receipt_type, assignee_account_id, received_date, completed_date, payment_method,
         total_amount, technician_income, updated_at)
        VALUES (?, ?, ?, '2026-10-07', '2026-10-07', '현금결제', ?, ?, ?)`)
        .bind(id, receipt, assignee, amount, amount / 2, now).run();
    }
    async function report(query = "", cookie = ownerCookie) {
      const response = await edge.fetch(`https://fixture.test/v1/admin/settlements?from=2026-10-01&to=2026-10-31${query}`, { headers: { cookie } });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("cache-control"), /private.*no-store/);
      assert.match(response.headers.get("x-robots-tag"), /noindex/);
      return (await response.json()).data;
    }
    const all = await report();
    assert.equal(all.totals.count, 5);
    assert.equal(all.user.role, "OWNER");
    assert.ok(all.filterOptions.receiptTypes.includes("온라인접수"));
    for (const [id, site, receipt] of fixtures) {
      const record = all.records.find((item) => item.publicId === `R-${id}`);
      const detail = await edge.fetch(`https://fixture.test/v1/admin/requests/R-${id}`, { headers: { cookie: ownerCookie } });
      const request = (await detail.json()).data.request;
      assert.equal(record.sourceSite, site);
      assert.equal(record.sourceSite, request.sourceSite);
      assert.equal(record.receiptType, receipt);
      assert.equal(record.receiptType, request.receiptType);
    }
    const combined = await report("&sourceSite=new&receiptType=" + encodeURIComponent("온라인접수") + "&pageSize=1");
    assert.equal(combined.records.length, 1);
    assert.equal(combined.totals.count, 2);
    assert.equal(combined.totals.totalAmount, 300);
    assert.equal(combined.totals.income, 150);
    assert.equal(combined.totals.outstandingAmount, 200);
    const second = await report("&sourceSite=new&receiptType=" + encodeURIComponent("온라인접수") + "&pageSize=1&page=2");
    assert.equal(second.totals.count, 2);
    assert.notEqual(second.records[0].publicId, combined.records[0].publicId);
    const multipleReceipts = await report("&receiptType=" + encodeURIComponent("온라인접수") + "&receiptType=" + encodeURIComponent("콜센터접수"));
    assert.equal(multipleReceipts.totals.count, 4);
    assert.equal(multipleReceipts.totals.totalAmount, 1500);
    assert.equal(multipleReceipts.records.length, 4);
    const profitUrl = "https://fixture.test/v1/admin/profit-shares?from=2026-10-01&to=2026-10-31";
    const profitResponse = await edge.fetch(profitUrl, { headers: { cookie: ownerCookie } });
    assert.equal(profitResponse.status, 200);
    assert.match(profitResponse.headers.get("cache-control"), /private.*no-store/);
    assert.match(profitResponse.headers.get("x-robots-tag"), /noindex/);
    const profit = (await profitResponse.json()).data;
    assert.equal(profit.policyVersion, "2026-10-09-v1");
    assert.equal(profit.totals.count, 5);
    assert.equal(profit.totals.income, 1550);
    assert.equal(profit.totals.ownerAmount, 1033);
    assert.equal(profit.totals.staffAmount, 325);
    assert.equal(profit.totals.advertisingAmount, 192);
    assert.equal(profit.totals.pendingCount, 0);
    assert.deepEqual(
      profit.records.find((item) => item.publicId === "R-unknown-other"),
      {
        publicId: "R-unknown-other", serialNumber: all.records.find((item) => item.publicId === "R-unknown-other").serialNumber,
        completedDate: "2026-10-07", receiptType: "기타접수", income: 800,
        performerName: "운영자", performerRole: "OWNER", allocationStatus: "ALLOCATED",
        ownerAmount: 800, staffAmount: 0, advertisingAmount: 0,
      },
    );
    assert.equal((await edge.fetch(profitUrl, { headers: { cookie: staffCookie } })).status, 403);
    assert.equal((await edge.fetch(profitUrl)).status, 401);
    assert.equal((await edge.fetch("https://fixture.test/v1/admin/profit-shares?from=2026-10-31&to=2026-10-01", { headers: { cookie: ownerCookie } })).status, 400);
    const exportUrl = "https://fixture.test/v1/analytics/operations?from=2026-10-01&to=2026-10-31";
    assert.equal((await edge.fetch(exportUrl, { headers: { cookie: ownerCookie } })).status, 401);
    const headers = { authorization: "Bearer " + ANALYTICS_KEY };
    const exported = await edge.fetch(exportUrl, { headers });
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get("cache-control"), /no-store/);
    const { data } = await exported.json();
    assert.ok(data.records.length > 0);
    assert.equal(data.nextCursor, null);
    for (const entry of data.records) {
      assert.match(entry.id, /^[a-f0-9]{64}$/);
      assert.ok(!["phone", "customerName", "publicId", "address1", "assignee"].some(field => field in entry));
    }
    assert.equal((await edge.fetch(exportUrl.replace("2026-10-31", "2026-10-32"), { headers })).status, 400);
    await db.prepare("UPDATE request_operations SET receipt_type = '온라인접수' WHERE request_id = 'unknown-other'").run();
    const pendingProfit = (await (await edge.fetch(profitUrl, { headers: { cookie: ownerCookie } })).json()).data;
    assert.equal(pendingProfit.totals.pendingCount, 1);
    assert.equal(pendingProfit.totals.pendingIncome, 800);
    assert.equal(pendingProfit.totals.ownerAmount + pendingProfit.totals.staffAmount + pendingProfit.totals.advertisingAmount, 750);
    const scoped = await report("&sourceSite=new&receiptType=" + encodeURIComponent("온라인접수") + "&assignee=settlement-owner", staffCookie);
    assert.deepEqual(scoped.records.map((record) => record.publicId), ["R-new-online-1"]);
    assert.equal(scoped.totals.totalAmount, 100);
    assert.equal(scoped.user.role, "STAFF");
    const empty = await report("&sourceSite=legacy&receiptType=" + encodeURIComponent("콜센터접수"));
    assert.equal(empty.totals.count, 0);
    assert.equal(empty.totals.totalAmount, 0);
    const invalid = await edge.fetch("https://fixture.test/v1/admin/settlements?from=2026-10-01&to=2026-10-31&sourceSite=bogus", { headers: { cookie: ownerCookie } });
    assert.equal(invalid.status, 400);
    const anonymous = await edge.fetch("https://fixture.test/v1/admin/settlements?from=2026-10-01&to=2026-10-31");
    assert.equal(anonymous.status, 401);
  } finally {
    await mf.dispose();
  }
});

function voxPayload(callId) {
  return {
    event: "call_analyzed",
    webhook_version: "v2",
    call: {
      call_id: callId,
      agent: { agent_id: VOX_AGENT, agent_version: "fixture-v1" },
      call_type: "inbound",
      from_number: "+82 10-9876-5432",
      to_number: "070-7917-5281",
      start_at: Date.now(),
      call_analysis: { custom_analysis_data: [
        { name: "privacy_notice_delivered", value: true },
        { name: "ai_identity_disclosed", value: true },
        { name: "service_request_confirmed", value: true },
        { name: "address_confirmed", value: true },
        { name: "address1", value: "서울특별시 광진구 가상로 1" },
        { name: "address2", value: "테스트 101호" },
        { name: "symptom", value: "가상 화면 불량" },
      ] },
    },
  };
}

async function signedVoxRequest(target, url, callId) {
  const rawBody = JSON.stringify(voxPayload(callId));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = await webcrypto.subtle.importKey(
    "raw", new TextEncoder().encode(VOX_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const bytes = new Uint8Array(await webcrypto.subtle.sign(
    "HMAC", key, new TextEncoder().encode(`${timestamp}.${rawBody}`),
  ));
  const signature = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return target.fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-webhook-timestamp": timestamp,
      "x-webhook-signature": `sha256=${signature}`,
    },
    body: rawBody,
  });
}

test("area blog candidates are selected before the recent limit and exclude hidden records", async () => {
  const { mf, db, edge } = await createFixture();
  try {
    const fixture = (id, overrides = {}) => ({
      schemaVersion: 1,
      postUrl: `https://blog.naver.com/combaksa_repair/${id}`,
      title: "가상 광진구 수리일지",
      contentType: "repair_diary",
      district: "광진구",
      publishedAt: "2026-09-20T00:00:00.000Z",
      ...overrides,
    });
    const local = fixture("224000000001", {
      title: "[남양주] 가상 노트북 수리 사례",
      excerpt: "테스트용 수리 결과를 확인했습니다.",
      contentType: "recommended",
      district: "",
      publishedAt: "2026-09-17T00:00:00.000Z",
    });
    const tagged = fixture("224000000002", {
      title: "가상 노트북 수리 기록", district: "경기도 남양주시 다산동", publishedAt: "2026-09-16T00:00:00.000Z",
    });
    const hidden = fixture("224000000003", { district: "남양주시" });
    const newer = Array.from({ length: 12 }, (_, i) => fixture(String(224000000010 + i)));
    const ingest = await post(edge, "/v1/blog/rss", { posts: [local, tagged, hidden, ...newer] });
    assert.equal(ingest.status, 200, await ingest.clone().text());
    await db.prepare("UPDATE blog_posts SET visibility = 'HIDDEN' WHERE post_id = ?").bind("224000000003").run();
    const recent = await edge.fetch("https://fixture.test/v1/blog/posts?limit=12");
    assert.equal(recent.status, 200);
    assert.deepEqual((await recent.json()).data.posts.map((row) => row.postUrl).sort(), newer.map((row) => row.postUrl).sort());

    const path = `https://fixture.test/v1/blog/area-posts?district=${encodeURIComponent("남양주시")}`;
    const regional = await edge.fetch(path);
    assert.equal(regional.status, 200);
    assert.match(regional.headers.get("cache-control"), /no-store/);
    assert.deepEqual((await regional.json()).data.posts.map((row) => row.postUrl), [local.postUrl, tagged.postUrl]);
    assert.equal((await edge.fetch("https://fixture.test/v1/blog/area-posts?district=unknown")).status, 400);
  } finally {
    await mf.dispose();
  }
});

test("bundled named entrypoint atomically handles parallel replay, conflict, and distinct same-phone requests", async () => {
  const { mf, db, edge } = await createFixture();
  try {
    const key = "fixture-submission-0001";
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => post(edge, "/v1/requests", requestBody(), key)),
    );
    assert.equal(responses.filter((response) => response.status === 201).length, 1);
    assert.equal(responses.filter((response) => response.status === 200).length, 9);
    const payloads = await Promise.all(responses.map((response) => response.json()));
    assert.equal(new Set(payloads.map((payload) => payload.data.publicId)).size, 1);
    assert.equal(payloads.filter((payload) => payload.data.replayed).length, 9);
    const requestId = await db.prepare("SELECT id FROM service_requests WHERE public_id = ?")
      .bind(payloads[0].data.publicId).first();
    for (const [table, column] of [
      ["request_status_history", "request_id"],
      ["request_serials", "request_id"],
      ["request_operations", "request_id"],
      ["notification_outbox", "request_id"],
    ]) {
      const related = await db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${column} = ?`)
        .bind(requestId.id).first();
      assert.equal(related.count, 1, `${table} should contain exactly one logical write`);
    }

    const conflict = await post(edge, "/v1/requests", requestBody({ symptom: "다른 증상" }), key);
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error.code, "IDEMPOTENCY_CONFLICT");

    const separate = await post(edge, "/v1/requests", requestBody(), "fixture-submission-0002");
    assert.equal(separate.status, 201);
    const count = await db.prepare(`
      SELECT COUNT(*) AS count FROM service_requests
      WHERE REPLACE(phone, '-', '') = '01012345678' AND source_site = 'new' AND source_channel = 'WEB'
    `).first();
    assert.equal(count.count, 2);

    const rssFailure = await post(edge, "/v1/blog/rss/status", { code: "FETCH_TIMEOUT" });
    assert.equal(rssFailure.status, 200);
    const syncState = await db.prepare("SELECT last_success_at, last_failure_at, last_error FROM blog_sync_state WHERE source = 'naver-rss'").first();
    assert.equal(syncState.last_success_at, null);
    assert.ok(syncState.last_failure_at);
    assert.equal(syncState.last_error, "FETCH_TIMEOUT");
  } finally {
    await mf.dispose();
  }
});

test("new customer endpoint rejects a token stored with legacy scope", async () => {
  const { mf, db, edge } = await createFixture();
  try {
    const created = await post(edge, "/v1/requests", requestBody(), "fixture-submission-0003");
    assert.equal(created.status, 201);
    const token = "legacy-token-copied-to-new-cookie";
    const digest = Buffer.from(await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString("hex");
    const requestRow = await db.prepare("SELECT id FROM service_requests WHERE source_site = 'new' LIMIT 1").first();
    await db.prepare(`INSERT INTO customer_lookup_sessions
      (id, token_hash, expires_at, created_at, site_scope) VALUES (?, ?, ?, ?, 'legacy')`)
      .bind("legacy-session", digest, "2099-01-01T00:00:00.000Z", "2026-09-09T00:00:00.000Z").run();
    await db.prepare(`INSERT INTO customer_lookup_session_requests
      (session_id, request_id, created_at) VALUES (?, ?, ?)`)
      .bind("legacy-session", requestRow.id, "2026-09-09T00:00:00.000Z").run();
    const response = await edge.fetch("https://fixture.test/v1/customer/requests", {
      headers: { cookie: `combaksa_new_lookup_session=${token}` },
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.code, "AUTH_REQUIRED");
  } finally {
    await mf.dispose();
  }
});

test("customer detail requires a new-site link and direct unlock creates only a new-site session", async () => {
  const { mf, edge } = await createFixture();
  try {
    const created = await post(edge, "/v1/requests", requestBody({
      name: "가상고객",
      password: "2468",
    }), "fixture-submission-detail");
    assert.equal(created.status, 201);
    const { publicId } = (await created.json()).data;

    const locked = await edge.fetch(`https://fixture.test/v1/customer/requests/${publicId}`);
    assert.equal(locked.status, 401);

    const unlock = await post(
      edge,
      `/v1/customer/requests/${publicId}/unlock`,
      { password: "2468" },
    );
    assert.equal(unlock.status, 200);
    const setCookie = unlock.headers.get("set-cookie");
    assert.ok(setCookie?.startsWith("combaksa_new_lookup_session="));
    const sessionCookie = setCookie.split(";", 1)[0];

    const detail = await edge.fetch(`https://fixture.test/v1/customer/requests/${publicId}`, {
      headers: { cookie: sessionCookie },
    });
    assert.equal(detail.status, 200);
    const payload = await detail.json();
    assert.equal(payload.data.request.publicId, publicId);
    assert.equal(payload.data.request.maskedName, "가**");
    assert.equal(payload.data.request.maskedPhone, "010-****-5678");
    assert.ok(Array.isArray(payload.data.history));
    assert.doesNotMatch(JSON.stringify(payload), /서울특별시 중구 세종대로 1/);
    assert.doesNotMatch(JSON.stringify(payload), /01012345678/);

    const logout = await edge.fetch("https://fixture.test/v1/customer/session", {
      method: "DELETE",
      headers: { cookie: sessionCookie },
    });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get("set-cookie") ?? "", /Max-Age=0/);
    const afterLogout = await edge.fetch(`https://fixture.test/v1/customer/requests/${publicId}`, {
      headers: { cookie: sessionCookie },
    });
    assert.equal(afterLogout.status, 401);
  } finally {
    await mf.dispose();
  }
});

test("setup remains non-bootstrapping while owner-only marketing and Vox APIs reuse core bindings", async () => {
  const { mf, db, edge } = await createFixture();
  try {
    const emptySetup = await edge.fetch("https://fixture.test/v1/admin/setup");
    assert.equal(emptySetup.status, 200);
    assert.deepEqual((await emptySetup.json()).data, { ownerExists: false, setupAllowed: false });

    await insertAdmin(db, {
      id: "primary",
      loginName: "admin",
      displayName: "운영자",
      role: "OWNER",
      password: "fixture-owner-password-123",
    });
    await insertAdmin(db, {
      id: "fixture-staff",
      loginName: "staff01",
      displayName: "가상직원",
      role: "STAFF",
      password: "2468",
    });
    const ownerCookie = await adminCookie(edge, "admin", "fixture-owner-password-123");
    const staffCookie = await adminCookie(edge, "staff01", "2468");

    const configuredSetup = await edge.fetch("https://fixture.test/v1/admin/setup");
    assert.deepEqual((await configuredSetup.json()).data, { ownerExists: true, setupAllowed: false });

    for (const path of ["/v1/admin/marketing/jobs", "/v1/admin/integrations/vox"]) {
      const anonymous = await edge.fetch(`https://fixture.test${path}`);
      assert.equal(anonymous.status, 401);
      const staff = await edge.fetch(`https://fixture.test${path}`, {
        headers: { cookie: staffCookie },
      });
      assert.equal(staff.status, 403);
    }

    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0, 0, 0, 0,
    ]);
    const upload = multipartBody({
      symptom: "가상 수리 증상",
      causeUnknown: "on",
      actionsTaken: "가상 부품 교체",
      verificationResult: "가상 정상 동작 확인",
      district: "광진구",
      photoConsent: "on",
      privacyReviewed: "on",
      photoEvidenceNote: "가상 이미지에 개인정보 없음",
    }, { name: "fixture.png", type: "image/png", bytes: png });
    const submitHeaders = {
      cookie: ownerCookie,
      "idempotency-key": "fixture-marketing-0001",
      "content-type": upload.contentType,
      "content-length": String(upload.body.byteLength),
    };
    const submitted = await edge.fetch("https://fixture.test/v1/admin/marketing/jobs", {
      method: "POST",
      headers: submitHeaders,
      body: upload.body,
    });
    const submittedPayload = await submitted.json();
    assert.equal(submitted.status, 201, JSON.stringify(submittedPayload));
    const submittedData = submittedPayload.data;
    assert.equal(submittedData.status, "QUEUED");
    assert.equal(submittedData.replayed, false);

    const retryUpload = multipartBody({ symptom: "ignored retry body" });
    const replay = await edge.fetch("https://fixture.test/v1/admin/marketing/jobs", {
      method: "POST",
      headers: {
        ...submitHeaders,
        "content-type": retryUpload.contentType,
        "content-length": String(retryUpload.body.byteLength),
      },
      body: retryUpload.body,
    });
    assert.equal(replay.status, 200);
    assert.deepEqual((await replay.json()).data, { ...submittedData, replayed: true });
    assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM marketing_jobs").first()).count, 1);
    assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM marketing_job_assets").first()).count, 1);

    const jobs = await edge.fetch("https://fixture.test/v1/admin/marketing/jobs?limit=10", {
      headers: { cookie: ownerCookie },
    });
    assert.equal(jobs.status, 200);
    const jobsPayload = await jobs.json();
    assert.equal(jobsPayload.data.jobs.length, 1);
    assert.equal(jobsPayload.data.jobs[0].id, submittedData.jobId);
    assert.equal(jobsPayload.data.jobs[0].idempotencyKey, undefined);
    assert.equal(jobsPayload.data.jobs[0].requestedBy, undefined);

    const vox = await edge.fetch("https://fixture.test/v1/admin/integrations/vox?limit=10", {
      headers: { cookie: ownerCookie },
    });
    assert.equal(vox.status, 200);
    const voxPayload = await vox.json();
    assert.equal(voxPayload.data.health.configured, true);
    assert.equal(voxPayload.data.summary.total, 0);
    assert.doesNotMatch(JSON.stringify(voxPayload), new RegExp(VOX_SECRET));
  } finally {
    await mf.dispose();
  }
});

test("Vox processing is globally idempotent across ten new calls and legacy-to-new replay", async () => {
  const { mf, db, edge, core } = await createFixture();
  try {
    const callId = "fixture-new-call-10x";
    const responses = await Promise.all(Array.from({ length: 10 }, () =>
      signedVoxRequest(edge, "https://fixture.test/v1/vox", callId)));
    assert.ok(responses.every((response) => response.status === 200));
    const statuses = await Promise.all(responses.map((response) => response.json()));
    assert.equal(statuses.filter((body) => body.status === "created").length, 1);
    assert.equal(statuses.filter((body) => body.status === "duplicate").length, 9);
    const intake = await db.prepare("SELECT request_id FROM integration_intakes WHERE external_id = ?").bind(callId).first();
    const source = await db.prepare("SELECT source_site, source_channel FROM service_requests WHERE id = ?").bind(intake.request_id).first();
    assert.deepEqual({ ...source }, { source_site: "new", source_channel: "VOX" });
    for (const table of ["request_status_history", "request_operations", "notification_outbox"]) {
      assert.equal((await db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE request_id = ?`).bind(intake.request_id).first()).count, 1);
    }

    const legacyCallId = "fixture-legacy-before-cutover";
    const legacy = await signedVoxRequest(core, "https://combaksa.pe.kr/api/integrations/vox/webhook", legacyCallId);
    assert.equal(legacy.status, 200);
    assert.equal((await legacy.json()).status, "created");
    const before = await db.prepare("SELECT request_id FROM integration_intakes WHERE external_id = ?").bind(legacyCallId).first();
    const replay = await signedVoxRequest(edge, "https://fixture.test/v1/vox", legacyCallId);
    assert.equal((await replay.json()).status, "duplicate");
    const after = await db.prepare("SELECT request_id FROM integration_intakes WHERE external_id = ?").bind(legacyCallId).first();
    assert.equal(after.request_id, before.request_id);
    assert.equal((await db.prepare("SELECT source_site FROM service_requests WHERE id = ?").bind(before.request_id).first()).source_site, "legacy");
  } finally {
    await mf.dispose();
  }
});
