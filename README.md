# AMOS Desktop

The desktop app for the hosted AMOS assistant, with a local coding
entry on macOS and Omarchy. Conversations, company approvals and spending run on the
platform. The app also starts and reviews jobs through the separately installed
AMOS coding harness; Home Qwen jobs do not require a hosted conversation or
cloud sign-in.

Built with Tauri 2 (Rust core in `src-tauri/`, React interface in `src/`).

## Run

```sh
npm install
npm run tauri dev            # against https://app.amoslabs.com
AMOS_BASE_URL=http://localhost:3000 npm run tauri dev   # against a local platform
npm run tauri build          # AMOS.app / .dmg on a Mac, .msi / setup.exe on Windows
```

## How it talks to AMOS

- **Sign-in:** OAuth 2.1 with PKCE in the person's browser, via a one-time
  loopback callback. Sign-in also sends the public half of an Ed25519 approval
  key, which the consent screen binds to the person. Tokens and the key are in
  the OS keychain (Keychain on macOS, Credential Manager on Windows).
- **Conversation:** `POST /api/v1/companion/sessions` with `mode: conversation`,
  then the session socket. The socket runs in Rust so it can carry the sign-in
  header; it reconnects and resumes from the last event seen.
- **Microphone:** Hands-free listening detects speech locally, resamples clips to 24 kHz mono PCM and posts them to the hosted companion session. To interrupt during a reply, speak over it. With the wake phrase enabled, address AMOS. Playback pauses when the microphone detects a possible interruption and resumes if the sound is too short or the words are ignored.
- **Speech:** `response.audio` frames (24 kHz PCM) play as they arrive. Typing
  while AMOS is speaking stops playback and sends `playback.interrupted` with the
  last frame heard; **Stop** sends `response.cancel`.
- **Approvals:** request a challenge, sign its exact text, then approve or deny
  with the signature; the app then sends `approval.settled`.
- **Files:** attach with `POST .../files`; made files download from
  `GET .../files/{id}`.
- **Pages:** `display.present` with `render: sandboxed_frame` goes in an iframe
  with every sandbox permission off.

The current client requires the AMOS companion API for sign-in, speech and conversation. A standalone OpenAI-compatible model endpoint does not implement that API. The Mac and Omarchy clients can continue a shared conversation when the platform supplies the Continuity endpoints.

## Hands-free in the office

Choose **Home**, **Work**, or **Coding** and sign in if prompted. Type in the conversation or select **Talk** to turn on the microphone. You can switch between typing and speaking in the same conversation. Leave the app open while using other applications. The microphone indicator shows when listening starts. AMOS transcribes detected speech on the hosted service. With **Start with “Hey AMOS”** enabled, say “Hey AMOS, what’s next?” or say “Hey AMOS,” wait for the tone, then speak. After Amos finishes an invited reply, you have eight seconds to start a follow-up without repeating its name. After a pause, use the wake phrase again. Turn the checkbox off for continuous conversation. **Stop listening** or “AMOS, stop listening” closes the microphone.

Choose **Microphone** in the conversation to use the system default or a specific input, such as a USB webcam. **Refresh microphones** reveals device names when permission is needed. While Talk is on, the app shows the active input. The choice is saved on this computer.

On Omarchy, WebKit uses the GStreamer audio plugins to open the microphone and play replies. If AMOS cannot find a device that works in other apps, install them with `omarchy pkg add gst-plugins-base gst-plugins-good` and reopen AMOS.

Choose Amos, Ames, Ryan, Bella or George in the conversation toolbar, or say “AMOS, switch to Bella.” The desktop remembers your voice and speaking speed. Amos defaults to 1.15× in conversation. Use the speed slider or select **Use voice default** to reset it. “AMOS, open coding” opens the local workspace. “AMOS, draft a coding task: review the sign-in form” fills in the task for you to review before starting the job.

## Continue from Omarchy to terminal to Mac

Open the AMOS bar widget on Omarchy and choose **Continue in terminal**. In the terminal, use `/continuity connect` for production (or `/continuity connect <staging-origin>`) and `/continuity company`. Use `/continuity personal` for the personal stream. On the Mac, launch AMOS Desktop, choose the matching conversation, and sign in as the same operator in the same company and environment. A staging app started with `AMOS_BASE_URL` keeps its credentials separate from production.

The desktop reloads shared messages and job reports while visible. **Clear context** starts a fresh model context and keeps the journal. **Forget** asks for confirmation and removes the selected message from the shared journal. To verify a handoff, correct a deadline in the terminal, ask about it on the Mac, revise the running job, and verify the original job ID and a single copy of the exchange back in the terminal. Lincoln’s iPhone build joins this same test when available.

The **Mac desktop handoff** workflow on the feature branch builds and launches a test app and uploads it as `AMOS-macOS-test`. Release signing, notarization, and the public download are separate steps.

## Local coding on Mac and Omarchy

Open **Coding** on the home screen or conversation toolbar. Choose a Git
repository, enter a task and select Home Qwen or hosted AMOS Intelligence. The
harness runs the job in an isolated worktree. An optional check command requires
explicit approval; without approved checks the job is only partially verified.
The latest local review shows progress, the summary, checks and the plain-text patch.

Install the reviewed `amos-agent-cli` launcher at
`~/.local/bin/amos-coding-agent`. This deliberately does not use `agent` on PATH,
which may name an unrelated program. The native bridge supports local job and worker inbox commands, uses separate arguments without a shell, and bounds
response size and time. Windows launcher integration is not included yet.

**Worker questions** polls the local harness while the Coding screen is open.
Choose a question, enter your answer, and select **Send answer** to resume the
waiting job. A shared question labels the assignment that receives the answer.
Closing AMOS Desktop leaves the worker and its pending question available.
Reopen **Coding** to answer, or expand **Recent answers** for the saved history.

For the desktop inbox regression, run `npm run build && node test/worker-inbox.browser.mjs` on Linux with Chromium installed. For the native round trip, build with `npm run tauri build -- --no-bundle`, then run `python test/worker_inbox_native.py` on Omarchy with the sibling amos-agent-cli checkout, its installed launcher and private display dependencies. The test uses its own worker state and compositor. It interrupts a disposable worker, reopens the release app, submits an answer and checks the history after another relaunch.

Under **Review on iPhone**, choose **Connect phone review** and finish sign-in in
your browser using the same account and company as AMOS Companion. New jobs
share titles, status, summaries, and check commands and results. Including the
code changes and reviewer’s notes is a separate choice when starting a job.
For a job started before connecting, open the review and choose **Share this job**.
Reviews waiting for a connection stay on the computer. Once delivered, open
**Coding** in AMOS Companion on iPhone. Phone review requires the corresponding
managed-platform API and Companion build.

Checks: `npm test`, `npm run build`, and `cargo test --manifest-path src-tauri/Cargo.toml`.
