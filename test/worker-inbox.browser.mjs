// Run after npm run build on Linux with Chromium installed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const dist = new URL("../dist/", import.meta.url);
const question = { owner: "pilot", job: "012345abcdef", question: "q1", text: "Which field?",
  task: "Update the frontend consumer", agent: "Coding", assignment: "pilot-1", shared: true };

const server = createServer(async (req, res) => {
  try {
    const name = req.url === "/" ? "index.html" : req.url.slice(1);
    if (!/^(index\.html|assets\/[\w.-]+)$/.test(name)) { res.writeHead(404).end(); return; }
    res.setHeader("Content-Type", name.endsWith(".css") ? "text/css" : name.endsWith(".js") ? "text/javascript" : "text/html");
    res.end(await readFile(new URL(name, dist)));
  } catch { res.writeHead(404).end(); }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const profile = await mkdtemp(path.join(tmpdir(), "amos-webview-"));
const chrome = spawn("chromium", ["--headless", "--disable-gpu", "--remote-debugging-port=0",
  "--user-data-dir=" + profile, "about:blank"], { stdio: "ignore" });
const exited = once(chrome, "exit");
let ws;

async function waitFor(read) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(30);
  }
  throw new Error("Timed out waiting for the worker inbox");
}

try {
  const port = await waitFor(async () => {
    try { return (await readFile(path.join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]; }
    catch { return false; }
  });
  const [tab] = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
  ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise(resolve => ws.addEventListener("open", resolve, { once: true }));
  let seq = 0;
  const pending = new Map();
  ws.addEventListener("message", ({ data }) => {
    const { id, result, error, method, params } = JSON.parse(data);
    if (method === "Runtime.exceptionThrown") console.error(params.exceptionDetails.exception?.description);

    if (!pending.has(id)) return;
    const [resolve, reject] = pending.get(id);
    pending.delete(id);
    if (error) reject(new Error(error.message)); else resolve(result);
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, [resolve, reject]);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const { result, exceptionDetails } = await request("Runtime.evaluate", { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  await request("Runtime.enable", {});
  await request("Page.enable", {});
  await request("Page.addScriptToEvaluateOnNewDocument", { source: `
    const question = ${JSON.stringify(question)};
    window.calls = 0;
    window.__TAURI_INTERNALS__ = { transformCallback: () => 1, invoke: async (cmd, args) => {
      if (cmd === "auth_status") return {signed_in:true};
      if (cmd === "start_conversation") {
        if (args.shared !== "company") throw Error("wrong stream");
        return {session_id:"session",tenant_id:"test-company",continuity_id:"shared"};
      }
      if (cmd === "shared_history") {
        if (sessionStorage.getItem("revoked")) throw Error("Membership unavailable (HTTP 403)");
        const messages = [{seq:1,event:{event_id:"a",kind:"user",text:"Friday",conversation_id:"shared"}},
          {seq:2,event:{event_id:"b",kind:"user",supersedes:"a",text:"Change the deadline to Tuesday",conversation_id:"shared"}}];
        if (sessionStorage.getItem("forgot")) messages.push({seq:3,event:{event_id:"f",kind:"forget",target:"a",conversation_id:"shared"}});
        return {events:messages.filter(e=>e.seq>args.after),more:false};
      }
      if (cmd === "shared_jobs") return {jobs:[{device_id:"desktop",job_id:"original-job",title:"Tuesday draft",status:"running",reported_at:"2026-12-02T12:00:00Z"}]};
      if (cmd === "forget_shared_message") {
        if (args.target !== "a" || args.session !== "session") throw Error("wrong forget target");
        sessionStorage.setItem("forgot","1");
        return;
      }
      if (cmd === "coding_inbox") {
        const answer = sessionStorage.getItem("answer");
        const snapshot = answer ? { questions: [], answers: [{ ...question, answer }] } : { questions: [question], answers: [] };
        snapshot.decisions = [{owner: question.owner, job: question.job, action: "a".repeat(32), shared: true, status:"pending", summary:"Fixture"}];
        if (window.holdRefresh) {
          window.holdRefresh = false;
          return new Promise(resolve => { window.finishRefresh = () => resolve(snapshot); });
        }
        return snapshot;
      }
      if (cmd === "coding_open_decision") {
        window.reviewClick = args;
        return;
      }
      if (cmd === "coding_answer") {
        window.calls++;
        if (args.owner !== question.owner || args.job !== question.job || args.question !== question.question) throw new Error("Wrong address");
        await new Promise(resolve => { window.finishAnswer = resolve; });
        sessionStorage.setItem("answer", args.answer);
        return { id: args.job, status: "queued" };
      }
      return 1;
    }};
    window.button = text => [...document.querySelectorAll("button")].find(b => b.textContent === text);
  ` });
  await request("Page.navigate", { url: "http://127.0.0.1:" + server.address().port });
  async function openCoding() {
    await waitFor(() => evaluate("typeof button !== 'undefined' && !!button('Coding')"));
    await evaluate("button('Coding').click()");
  }
  await openCoding();
  await waitFor(() => evaluate("!!button('Review decision')"));
  await evaluate("button('Review decision').click()");
  assert.deepEqual(await evaluate("window.reviewClick"), {owner: question.owner, job: question.job, action: "a".repeat(32)});

  await waitFor(() => evaluate("!!document.querySelector('form.worker-question')"));
  assert.ok(await evaluate("document.body.textContent.includes('All workers on this assignment')"));
  await evaluate(`const field = document.querySelector(".worker-question textarea");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "rows");
    field.dispatchEvent(new Event("input", {bubbles:true}));
    window.holdRefresh = true; button("Refresh inbox").click();`);
  await waitFor(() => evaluate("!!window.finishRefresh && !button('Send answer').disabled"));
  await evaluate('const form = document.querySelector(".worker-question"); form.requestSubmit(); form.requestSubmit()');
  assert.equal(await evaluate("calls"), 1);
  await evaluate("finishAnswer()");
  await waitFor(() => evaluate("document.body.textContent.includes('Recent answers (1)')"));
  await evaluate("finishRefresh()");
  assert.equal(await evaluate("!!document.querySelector('form.worker-question')"), false);
  await request("Page.reload", {});
  await openCoding();
  await waitFor(() => evaluate("document.querySelector('.worker-history .coding-summary')?.textContent === 'rows'"));
  console.log("Worker inbox rendered, rejected a double submit and stale poll, and restored answered history on reopening.");
  await request("Page.reload", {});
  await waitFor(() => evaluate("!!button('Continue company conversation')"));
  await evaluate("button('Continue company conversation').click()");
  await waitFor(() => evaluate("document.body.innerText.includes('Change the deadline to Tuesday')"));
  assert.ok(await evaluate("document.body.textContent.includes('Amends an earlier message') && document.body.textContent.includes('Tuesday draft')"));
  await evaluate("button('Forget').click()");
  await waitFor(() => evaluate("!!button('Confirm forget')"));
  await evaluate("button('Confirm forget').click()");
  await waitFor(() => evaluate("document.body.innerText.includes('Change the deadline to Tuesday') && !document.body.innerText.includes('Friday')"));
  await evaluate("sessionStorage.setItem('revoked','1')");
  await waitFor(() => evaluate("!!button('Sign in')"));
  assert.equal(await evaluate("document.body.textContent.includes('Tuesday')"),false);
  console.log("Shared conversation rendered its amendment and running job, applied forget, and cleared on revocation.");
} finally {
  ws?.close();
  chrome.kill();
  await exited;
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
