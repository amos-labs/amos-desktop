# AMOS Desktop

The Mac and Windows app for the hosted AMOS assistant, with a local coding
entry on Mac. Conversations, company approvals and spending run on the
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
- **Microphone:** Hands-free listening detects speech locally, resamples clips to 24 kHz mono PCM and posts them to the hosted companion session. Speaking during playback interrupts the response.
- **Speech:** `response.audio` frames (24 kHz PCM) play as they arrive. Typing
  while AMOS is speaking stops playback and sends `playback.interrupted` with the
  last frame heard; **Stop** sends `response.cancel`.
- **Approvals:** request a challenge, sign its exact text, then approve or deny
  with the signature; the app then sends `approval.settled`.
- **Files:** attach with `POST .../files`; made files download from
  `GET .../files/{id}`.
- **Pages:** `display.present` with `render: sandboxed_frame` goes in an iframe
  with every sandbox permission off.

The current client requires the AMOS companion API for sign-in, speech and conversation. A standalone OpenAI-compatible model endpoint does not implement that API. iPhone conversation sync is outside this build.

## Local coding on Mac

Open **Coding** on the home screen or conversation toolbar. Choose a Git
repository, enter a task and select Home Qwen or hosted AMOS Intelligence. The
harness runs the job in an isolated worktree. An optional check command requires
explicit approval; without approved checks the job is only partially verified.
The latest local review shows progress, the summary, checks and the plain-text patch.

Install the reviewed `amos-home-agent` launcher at
`~/.local/bin/amos-coding-agent`. This deliberately does not use `agent` on PATH,
which may name an unrelated program. The native bridge runs fixed worker commands
with separate arguments and bounds response size and time. Windows launcher
integration is not included yet.

Under **Review on iPhone**, choose **Connect phone review** and finish sign-in in
your browser using the same account and company as AMOS Companion. New jobs
share titles, status, summaries, and check commands and results. Including the
code changes and reviewer’s notes is a separate choice when starting a job.
For a job started before connecting, open the review and choose **Share this job**.
Reviews waiting for a connection stay on the computer. Once delivered, open
**Coding** in AMOS Companion on iPhone. Phone review requires the corresponding
managed-platform API and Companion build.

Checks: `npm test`, `npm run build`, and `cargo test --manifest-path src-tauri/Cargo.toml`.
