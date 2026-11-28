# Audit: app-wide theme fix and D2 regression (2026-11-28)

Scope: fix the shared theme tokens, re-verify the read-only 4G controller detail page (D2,
`/scada/controllers/[id]`) and check that nothing regressed. No backend, API, MQTT, permission or
dependency changes. Nothing was committed or deployed.

## 1. Issues found

| # | Issue | Where |
|---|---|---|
| 1 | Semantic colour classes (`border-border`, `text-muted-foreground`, `bg-card`, `from-foreground`, …) compiled to invalid CSS. | Every page |
| 2 | Opacity variants of those classes (`border-border/50`, `bg-card/60`, `hover:bg-muted/50`, `bg-primary/10`, …) were not generated at all. | Every page |
| 3 | Visible symptoms: white borders in dark mode; invisible gradient headings on Devices, TTN and Documentation; modal panels without their background; dead sidebar hover. | Every page |
| 4 | Light theme was largely unreadable. | Every page |
| 5 | The sidebar's active item, its logo accent and role badge used neon colours that only work in dark mode. | `AppSidebar` |
| 6 | D2/D1 controller pages: banners, status text and chart colours only worked in dark mode (offline banner about 1.5:1 contrast on white). | Controller pages |

## 2. Root cause

`tailwind.config.js` mapped each semantic colour to `var(--x)`, while `globals.css` defines those
variables as bare HSL triplets (`--border: 217.2 33% 22%`). The browser therefore received
`border-color: 217.2 33% 22%`, which is invalid, and fell back to the text colour. Tailwind cannot
apply opacity to an opaque `var()` string, so it silently skipped every `/NN` variant. The raw
CSS in `globals.css` already used the correct `hsl(var(--x))` form, apart from one gradient.

## 3. Files modified

| File | Change |
|---|---|
| `frontend/tailwind.config.js` | All 19 semantic tokens → `hsl(var(--x) / <alpha-value>)` (root fix). |
| `frontend/src/app/globals.css` | `.gradient-text` gradient wrapped in `hsl()`. |
| `frontend/src/lib/animations.ts` | Switch colours wrapped in `hsl()`. |
| `frontend/src/components/AppSidebar.tsx` | Light-mode variants for the active item, active pill, logo accent and role badge; dark colours unchanged. |
| `frontend/src/app/scada/controllers/page.tsx`, `[id]/page.tsx`, `components/controllers/**` | `text-{hue}-300/400` → `text-{hue}-700 dark:text-{hue}-300/400` (31 places); dark colours unchanged. |
| `frontend/src/components/controllers/detail/AiTrendCharts.tsx` | Theme-aware chart palette (dark unchanged; light uses cyan-600, amber-600 and slate-500); legend labels use the foreground colour. |

## 4. Measured effect

Automated sweep of 20 routes at 1440 px in Chrome, in each theme:

| Metric | Before | After |
|---|---|---|
| Invalid semantic-colour CSS rules per page | 48 | 0 |
| Dark: bright fallback borders | 190 | 2 (Google's own sign-in button) |
| Dark: broken gradient headings | 4 | 0 |
| Light: text below 1.5:1 contrast | 576 | 1 (decorative `·` separator, coloured `text-border` by design) |
| Light: text from 1.5:1 to 3:1 contrast | n/a | 60 (page-specific accents, see §9) |
| D2 page, both themes, 1440 and 390 px | n/a | 0 invisible, 0 low-contrast |

## 5. Test results (fresh runs on the final code)

| Check | Result |
|---|---|
| Frontend unit tests | 22/22 |
| Backend tests | 172/172 |
| Frontend and backend `tsc --noEmit` | pass |
| `next lint` | no warnings or errors |
| Production build | pass (`/scada/controllers` 6.58 kB, `/scada/controllers/[id]` 12.9 kB) |
| D2 browser suite (isolated backend, throwaway DB, local broker) | 63/63 |
| D2 responsive suite (820, 390 and 1024 px, 6 h gap view) | 20/20 in Chrome, 20/20 in Edge |

Both earlier D2 axis fixes are confirmed:
- the mobile chart keeps its first and last time labels;
- the 6 h axis is labelled evenly across the whole window, not only where data exists.

## 6. Responsive results

Coverage:
- **Widths:** 390, 820, 1024 and 1440 px.
- **Pages:** Dashboard, Devices, Controllers, TTN, Documentation and Settings, in both themes.
- **Browsers:** Chrome 158 and Edge 158, headless.

Results:
- **Overflow:** no horizontal overflow on any page.
- **Sidebar:** it doesn't cover content (off-canvas below 1024 px, 232 px wide at 1024 px).
- **Add Device modal:** it fits the viewport at 390 and 1440 px in both themes.
- **Hover:** sidebar hover changes background and text colour in both themes.

## 7. Theme results

- **Dark theme:** the existing look is kept. Borders, muted text, cards, primary buttons and gradient headings now render as the design intended.
- **Light theme:** usable. The shared shell (sidebar and top bar) and the 4G controller pages are fully readable.
- **Sweep coverage:** 20 routes in each theme. The automated checks covered text visibility, gradient headings, borders, raw-variable rules, overflow and console errors.

## 8. Security review

- **The diff only changes CSS classes and colours.** It adds no requests, endpoints, socket emits, storage access, environment-variable reads or dependencies (`next-themes` was already installed).
- **Write requests:** none were sent to the API during any sweep. `/api/controllers` received GET (and CORS preflight) only.
- **Sockets:** controller sockets emit only join/leave.
- **I/O panels:** they contain zero interactive elements.
- **Commands:** `CONTROLLER_COMMANDS_ENABLED` and `CONTROLLER_MQTT_SUBSCRIBE` stayed off.
- **Hidden fields:** none of the hidden fields (topics, SIM details, credentials) are rendered.
- **Authorization:** a super_admin who does not own a controller still gets "Controller not found", so ownership checks are unchanged.

## 9. Remaining limitations

| Item | Detail |
|---|---|
| Light-mode accents | About 60 elements on Login, Register, Dashboard, Devices, SCADA, Documentation, OMS, Reports and Tickets still use dark-mode neon colours (`text-[#00e5ff]`, `text-emerald-400`, stat numbers). Readable but below 3:1 on white. This is page-by-page polish, not part of the shared fix. |
| Login hydration warning | Pre-existing, development only. A signed-in user who opens `/login` gets a React hydration warning from `LoginForm`: the Suspense boundary hydrates after `AuthGuard` sets `loading`. React recovers and the redirect works. |
| Modal accessibility | The app's custom modals have no `role="dialog"` or `aria-modal`. |
| Browser coverage | Headless Chrome and Edge only, with simulated viewports. Not covered: Firefox, Safari, real phones or tablets. |

## 10. Recommended next phase

D3, the rest of the original Stage D brief, remains:
- DO commands and AO setpoints;
- pending, timeout and failed states;
- confirmations;
- a labelled simulation mode.

Backend support already exists:
- `POST /api/controllers/:id/commands` (owner plus control role, rate-limited, gated by `CONTROLLER_COMMANDS_ENABLED`);
- the command audit at `GET /:id/commands`;
- the `controllerCommandUpdate` socket event.

D3 needs scope decisions before implementation (see the readiness notes delivered with this audit). The light-mode accent polish (§9) is a separate, low-risk follow-up.
