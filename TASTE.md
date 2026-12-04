# airship — taste brief (shelf, 2026-12-03)

airship grows from a one-shot installer into a **shelf**: one page on Trey's phone that always holds the current build of every app an agent has finished, says what changed, and knows from the app itself whether he has opened it.

## Direction

**Chosen: Layered paper cut, recoloured onto deep greens.** Each app is a cut plane: the current build sits on top with a soft shadow, and the builds it replaced sit beneath it, offset by a few pixels. The stack *is* the history. Planes rise or settle slowly when their state changes. It reads as a calm tool, it gives depth without 3D, and it maps one-to-one onto the data (newest on top).

- The card's top plane is `#24453f` and its edge `#2f5a50`, not the other way round: sage text on `#2f5a50` is 3.2:1 and fails WCAG AA, while on `#24453f` it passes. The planes beneath use darker `#1f3d37` / `#1a3530`, offset 6 and 12 px.
- Page `#16302b`, planes `#24453f` / `#2f5a50`, sage `#8fae9a` for secondary text, ink `#e6efe9`, and one signal colour `#f2b84b` used only for "new, not opened yet" and "behind". The colours come from the paper-cut candidate's greens, with no cream stock.
- Rejected: **TestFlight clone** (white list, blue pills): it would look borrowed, and the job here is different (agents drop builds, the app answers back). **Swiss grit / Riso / Sodium**: used by the last three projects. **Lit night room (3D)**: a phone page Trey opens for five seconds at a time needs to be instant, not a scene.

## References

- [TestFlight overview](https://developer.apple.com/testflight/). Take: builds arrive automatically for internal testers; the invite carries a description of the build. Leave: the TestFlight app and email invites.
- [TestFlight in App Store Connect](https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview). Take: builds expire (90 days there; here, when the profile expires), and feedback comes from inside the app. Leave: the account and review machinery.
- [Diawi](https://www.diawi.com/). Take: one link per build, with an optional comment shown on the install page, which here becomes "what changed". Leave: upload-to-a-stranger hosting.
- airship's own install page (`build_index_html` in `airship.py`). Take: Safari-only guidance and the service-worker kill switch. Leave: the placeholder icon and the dead link 45 s after a download.
- The paper-cut candidate in the `taste` skill (stacked planes, soft shadows, slow parallax).

## Ambition

- The phone, not the server, says "delivered": the app's first launch sends a receipt, and the agent that dropped the build waits on it.
- Build notes appear inside the app on first open, so Trey reads what changed where he will notice it.
- The shelf knows which installed apps are behind the newest build, or behind `main`.
- `airship pack` removes the three most common failures (locked keychain, `.app` instead of `.ipa`, profile mismatch) from every project.

## Craft marks (what shows at full zoom)

- The real app icon, extracted from the IPA, masked to the iOS squircle, at 2× and 3×.
- Version and build number in tabular figures (`1.4.2 (117)`), using an en dash in ranges and `×`, `…` and curly quotes in notes.
- Nested radii are concentric; borders are one device pixel, tinted green, not grey.
- State words match the system: Install, Installing… with byte progress, Installed, Opened, Behind.
- Relative times ("12 min ago") show the exact local time on long-press/hover.

## UX patterns

- Use: one card per app, newest drop first; one primary button per card; a pull-to-refresh-free live page (server-sent events); a web clip icon so it lives on the home screen; links that never die while a build is current.
- Refuse: confirm dialogs, login, a dashboard of charts, notification storms (one push per build, ever), modal sheets on the web page.

## Technical preferences

- Shelf service: Bun + TypeScript in `shelf/`, using kit (`sqlite` openDb/migrate, `service` healthHandler/requestGuard, `notify`, `launchd`/`deploy`). Binds 127.0.0.1:4193, published at `tailscale serve --https=4194`.
- `airship.py` stays a single-file uv script; new subcommands `pack` and `drop` talk to the shelf over HTTP. The legacy `airship.py <ipa>` keeps working, unchanged.
- App side: a TreyKit module (`TreyShelf`, iOS 17+) with no dependencies, which sends the receipt and shows the build note.
- Page budget: no framework, < 30 KB HTML+CSS+JS before icons, first render < 300 ms on the phone over the tailnet.

## Quality bar (checks an agent can run)

- `bash verification/check.sh`: the model passes, and every broken variant fails on its named rule.
- `uv run --with pytest --with segno pytest tests/` and `bun run --cwd shelf test` pass with per-test timeouts.
- `webshot` of the shelf at 390×844 and 1280×800, light-OS and dark-OS, with 0, 1 and 6 apps, and in every card state; no overflow, no `undefined`/`NaN`.
- A real-device round trip: drop → push → Install → first launch → receipt → `airship drop --wait opened` exits 0.

## Avoid

- Cream or warm off-white, warm serif body text, Black-weight tight headlines, oversized display type.
- Delivery jargon as decoration ("parcel", "dispatched"). State words stay plain.
- Spinners that flash; layout that jumps when an icon loads (reserve 60×60).
