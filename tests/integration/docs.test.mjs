import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import test from "node:test";

// Each case starts the API in a separate process, because the documentation routes are decided when the app loads.
async function startApi(env) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { app } from "./src/app.ts";
    const server = app.listen(0, "127.0.0.1", () => process.send(server.address().port));
  `], { env: { ...process.env, ENABLE_DOCS: "", ENABLE_SWAGGER_AUTH: "", APP_ENV: "", ...env }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const port = await Promise.race([once(child, "message").then(([message]) => message),
    once(child, "exit").then(([code]) => { throw new Error("API subprocess exited " + code); })]);
  return { url: "http://127.0.0.1:" + port, stop: () => child.kill() };
}

test("production with ENABLE_DOCS serves the documentation but never the demo token", async () => {
  const api = await startApi({ APP_ENV: "production", ENABLE_DOCS: "true", ENABLE_SWAGGER_AUTH: "true" });
  try {
    const page = await fetch(api.url + "/swagger/");
    assert.equal(page.status, 200);
    assert.match(await page.text(), /SwaggerUIBundle/);
    const spec = await fetch(api.url + "/openapi.json");
    assert.equal(spec.status, 200);
    const document = await spec.json();
    assert.ok(document.paths["/v1/plans/lookup"] && document.paths["/v1/admin/amcs"], "the published spec lists the newer endpoints");
    assert.equal((await fetch(api.url + "/swagger/swagger-ui-bundle.js")).status, 200);
    const demo = await fetch(api.url + "/v1/auth/demo-token", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.ok([401, 404].includes(demo.status), "no token is issued in production, got " + demo.status);
    assert.ok(!(await demo.text()).includes("mfk_"));
    assert.equal((await fetch(api.url + "/v1/amcs")).status, 401, "documentation does not open the API");
  } finally { api.stop(); }
});

test("production without ENABLE_DOCS exposes neither the documentation nor the demo token", async () => {
  const api = await startApi({ APP_ENV: "production", ENABLE_SWAGGER_AUTH: "true" });
  try {
    for (const path of ["/swagger/", "/swagger", "/openapi.json"]) assert.equal((await fetch(api.url + path)).status, 404, path);
    const demo = await fetch(api.url + "/v1/auth/demo-token", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.ok([401, 404].includes(demo.status));
    assert.ok(!(await demo.text()).includes("mfk_"));
  } finally { api.stop(); }
});

test("development demo mode still issues a read-only demo token", async () => {
  const api = await startApi({ APP_ENV: "development", ENABLE_SWAGGER_AUTH: "true" });
  try {
    assert.equal((await fetch(api.url + "/swagger/")).status, 200);
    const response = await fetch(api.url + "/v1/auth/demo-token", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(response.status, 201);
    assert.match((await response.json()).token, /^mfk_/);
  } finally { api.stop(); }
});

test("login is the only route that works without a key, and it validates its input", async () => {
  const api = await startApi({ APP_ENV: "production" });
  try {
    const post = body => fetch(api.url + "/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await post({ email: "not-an-email", password: "x", role: "user" })).status, 400);
    assert.equal((await post({ email: "a@example.com", password: "x", role: "owner" })).status, 400);
    assert.equal((await fetch(api.url + "/v1/auth/login", { method: "POST", headers: { "content-type": "text/plain" }, body: "x" })).status, 415);
    for (const path of ["/v1/amcs", "/v1/schemes/search?q=axis", "/v1/admin/job-runs", "/v1/status"]) {
      assert.equal((await fetch(api.url + path)).status, 401, path + " needs a key");
    }
    assert.equal((await fetch(api.url + "/v1/admin/users", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
  } finally { api.stop(); }
});
