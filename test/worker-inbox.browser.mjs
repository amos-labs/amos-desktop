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
    if (!/^(index\.html|mic-worklet\.js|assets\/[\w.-]+)$/.test(name)) { res.writeHead(404).end(); return; }
    res.setHeader("Content-Type", name.endsWith(".css") ? "text/css" : name.endsWith(".js") ? "text/javascript" : "text/html");
    res.end(await readFile(new URL(name, dist)));
  } catch { res.writeHead(404).end(); }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const profile = await mkdtemp(path.join(tmpdir(), "amos-webview-"));
const chrome = spawn("chromium", ["--headless", "--disable-gpu", "--autoplay-policy=no-user-gesture-required", "--remote-debugging-port=0",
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
    const callbacks = [];
    const events = new Map();
    window.voiceEvents = [];
    window.streams = {};
    window.emit = (event, payload) => callbacks[events.get(event)]?.({event, payload});
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext();
      await context.resume();
      const input = context.createMediaStreamDestination();
      window.say = (words, seconds = .55) => {
        window.words = words;
        const tone = context.createOscillator();
        tone.connect(input); tone.start(); tone.stop(context.currentTime + seconds);
      };
      window.micStream = input.stream;
      return input.stream;
    };
    window.__TAURI_INTERNALS__ = { transformCallback: cb => callbacks.push(cb) - 1, invoke: async (cmd, args, options) => {
      if (cmd === "plugin:event|listen") { events.set(args.event, args.handler); return args.handler; }
      if (cmd === "send_event") { window.voiceEvents.push(args); return; }
      if (cmd === "transcribe_clip") {
        if (args.byteLength < 16000 || !window.streams[options.headers["x-amos-session"]]) throw Error("Invalid microphone clip or session");
        window.clipCount = (window.clipCount || 0) + 1;
        return {heard:true,text:window.words};
      }
      if (cmd === "auth_status") { window.authChecked = true; return {signed_in:!sessionStorage.getItem("signedOut")}; }
      if (cmd === "start_conversation") {
        if (!["company","personal","coding"].includes(args.shared)) throw Error("wrong stream");
        const id = "session-" + Object.keys(window.streams).length;
        window.streams[id] = args.shared;
        window.openVoice = args.voice;
        window.lastShared = args.shared;
        setTimeout(() => window.emit("amos-connection", {session_id:id, state:"open"}), 20);
        return {session_id:id,tenant_id:"test-company",continuity_id:"shared-"+args.shared};
      }
      if (cmd === "shared_history") {
        if (sessionStorage.getItem("revoked")) throw Error("Membership unavailable (HTTP 403)");
        const stream = window.streams[args.session];
        if (stream !== "company") {
          const events = stream === "personal" && window.homeReply ? [{seq:1,event:{event_id:"home-reply",kind:"assistant",text:window.homeReply,conversation_id:"shared-personal"}}] : [];
          return {events:events.filter(e => e.seq>args.after),more:false};
        }
        const messages = [{seq:1,event:{event_id:"a",kind:"user",text:"Friday",conversation_id:"shared-company"}},
          {seq:2,event:{event_id:"b",kind:"user",supersedes:"a",text:"Change the deadline to Tuesday",conversation_id:"shared-company"}}];
        messages.push({seq:3,event:{event_id:"reply",kind:"assistant",text:"**Shared summary**",conversation_id:"shared-company"}});
        if (sessionStorage.getItem("forgot")) messages.push({seq:4,event:{event_id:"f",kind:"forget",target:"a",conversation_id:"shared-company"}});
        return {events:messages.filter(e=>e.seq>args.after),more:false};
      }
      if (cmd === "shared_jobs") return {jobs:[{device_id:"desktop",job_id:"original-job",title:"Tuesday draft",status:"running",reported_at:"2026-12-02T12:00:00Z"}]};
      if (cmd === "forget_shared_message") {
        if (args.target !== "a" || window.streams[args.session] !== "company") throw Error("wrong forget target");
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
  const waitForLauncher = () => waitFor(() => evaluate("document.querySelector('.home-panel nav') !== null"));
  for (const [mode, stream] of [["Coding", "coding"], ["Work", "company"], ["Home", "personal"]]) {
    await waitForLauncher();
    assert.deepEqual(await evaluate("[...document.querySelectorAll('button')].map(b => b.textContent)"), ["Home", "Work", "Coding"]);
    assert.equal(await evaluate("!!window.authChecked || !!window.micStream"), false);
    await evaluate(`button(${JSON.stringify(mode)}).click()`);
    const selector = mode === "Coding" ? ".coding-conversation textarea" : "footer textarea";
    await waitFor(() => evaluate(`document.querySelector('${selector}')?.disabled === false && button('Talk')?.disabled === false`));
    assert.equal(await evaluate("lastShared"), stream);
    assert.equal(await evaluate("!!window.micStream"), false);
    await evaluate(`{
      const field = document.querySelector('${selector}');
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, 'Typed turn');
      field.dispatchEvent(new Event('input', {bubbles:true}));
      button('Send').click();
    }`);
    await waitFor(() => evaluate(`voiceEvents.some(e => e.kind === 'message.send' && e.payload.text === 'Typed turn' && streams[e.expectedSession] === '${stream}')`));
    if (mode !== "Home") await request("Page.reload", {});
  }
  await evaluate("button('Talk').click()");
  await waitFor(() => evaluate("!!window.say && !!button('Stop listening') && document.body.textContent.includes('Listening for')"));
  assert.equal(await evaluate("openVoice"), "Amos");
  assert.equal(await evaluate("document.querySelector('#voice-speed').value"), "1.15");
  await evaluate(`{
    const slider = document.querySelector('#voice-speed');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(slider, '0.9');
    slider.dispatchEvent(new Event('input', {bubbles:true}));
  }`);
  await waitFor(() => evaluate("localStorage.getItem('amos.desktop.speech-rate') === '0.9'"));
  const markdown = "## Financial picture\n\n- **125 records** on file\n- *Coverage* is partial";
  await evaluate(`window.homeReply = ${JSON.stringify(markdown)}; emit("amos-event", { type:"response.begin", payload:{response_id:"example"} });
    emit("amos-event", { type:"response.text.delta", payload:{response_id:"example",text:${JSON.stringify(markdown)}} });
    emit("amos-event", { type:"response.done", payload:{response_id:"example",status:"completed"} });`);
  await waitFor(() => evaluate("document.querySelector('.reply h4')?.textContent === 'Financial picture'"));
  assert.equal(await evaluate("document.querySelector('.reply li strong').textContent"), "125 records");
  assert.equal(await evaluate("document.querySelector('.reply li em').textContent"), "Coverage");
  await evaluate("say('this is a conversation with a colleague')");
  await waitFor(() => evaluate("window.clipCount === 1"));
  assert.deepEqual(await evaluate("voiceEvents.filter(e => e.kind === 'message.send').map(e => e.payload.text)"), ["Typed turn"]);
  await evaluate("say('Hey AMOS, what is next?')");
  await waitFor(() => evaluate("voiceEvents.some(e=>e.kind==='message.send' && e.payload.text==='what is next?')"));
  await evaluate(`{
    const id = "reply-to-interrupt";
    const replyEvent = (type, payload) => emit("amos-event", { type, payload: {response_id:id, ...payload} });
    replyEvent("response.begin", {});
    const pcm = new Int16Array(24000);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(1800 * Math.sin(i / 8));
    const encoded = btoa(String.fromCharCode(...new Uint8Array(pcm.buffer)));
    for (let index = 0; index < 6; index++) replyEvent("response.audio", {index, generation:1, pcm:encoded});
    replyEvent("response.done", {status:"completed"});
  }`);
  await waitFor(() => evaluate("!!button('Stop')"));
  await evaluate("say('Hey Amos, change the subject', 1.3)");
  await waitFor(() => evaluate("voiceEvents.some(e => e.kind === 'message.send' && e.payload.text === 'change the subject')"));
  const interruption = await evaluate("voiceEvents.filter(e => e.kind === 'playback.interrupted')");
  assert.equal(interruption.length, 1);
  assert.equal(interruption[0].payload.response_id, "reply-to-interrupt");
  assert.equal(await evaluate(`streams[${JSON.stringify(interruption[0].expectedSession)}]`), "personal");
  await evaluate("say('Amos, switch to Bella')");
  await waitFor(() => evaluate(`document.querySelector('[aria-label="Assistant voice"]').value === 'af_bella'`));
  assert.equal(await evaluate("document.querySelector('#voice-speed').value"), "0.9");
  await evaluate("button('Use voice default').click()");
  await waitFor(() => evaluate("document.querySelector('#voice-speed').value === '1'"));
  await evaluate("button('Coding').click()");
  await waitFor(() => evaluate("window.lastShared === 'coding' && !!document.querySelector('#coding-task') && !!button('Stop listening')"));
  await evaluate("say('Amos, draft a coding task: Open the test project')");
  await waitFor(() => evaluate("document.querySelector('#coding-task').value === 'Open the test project'"));
  await evaluate("say('Amos, switch to work mode')");
  await waitFor(() => evaluate("window.lastShared === 'company' && !!button('Stop listening')"));
  await evaluate("say('Hey Amos, switch to home mode')");
  await waitFor(() => evaluate("window.lastShared === 'personal' && !!button('Stop listening')"));
  await evaluate("say('Amos, stop listening')");
  await waitFor(() => evaluate("micStream.getTracks().every(t=>t.readyState==='ended') && !!button('Talk')"));
  await evaluate("button('Home').click();");
  console.log("Hands-free audio used real capture blocks, ignored unaddressed speech, sent an addressed turn, selected Bella and stopped the microphone.");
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
  await waitFor(() => evaluate("!!button('Work')"));
  await evaluate("button('Work').click()");
  await waitFor(() => evaluate("document.body.innerText.includes('Change the deadline to Tuesday')"));
  assert.ok(await evaluate("document.body.textContent.includes('Amends an earlier message') && document.body.textContent.includes('Tuesday draft')"));
  assert.equal(await evaluate("document.querySelector('.reply strong').textContent"), "Shared summary");
  await evaluate("button('Forget').click()");
  await waitFor(() => evaluate("!!button('Confirm forget')"));
  await evaluate("button('Confirm forget').click()");
  await waitFor(() => evaluate("document.body.innerText.includes('Change the deadline to Tuesday') && !document.body.innerText.includes('Friday')"));
  await evaluate("sessionStorage.setItem('revoked','1')");
  await waitFor(() => evaluate("!!button('Sign in')"));
  assert.equal(await evaluate("document.body.textContent.includes('Tuesday')"),false);
  console.log("Shared conversation rendered its amendment and running job, applied forget, and cleared on revocation.");
  await evaluate("sessionStorage.setItem('signedOut','1')");
  await request("Page.reload", {});
  await waitForLauncher();
  await openCoding();
  await waitFor(() => evaluate("!!button('Sign in to chat') && !!document.querySelector('#coding-task')"));
  assert.equal(await evaluate("Object.keys(streams).length"), 0);
  console.log("Each mode opens directly with text and voice available. Signed-out Coding retains the local workspace.");
} finally {
  ws?.close();
  chrome.kill();
  await exited;
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
