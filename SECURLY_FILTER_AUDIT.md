# Securly filter audit

The linked screenshots are not an accessibility defect. They are Securly's
school-network block page (`Reason: Blocked by Category`). Securly classifies a
whole **domain**, not a single page, and the category is hidden behind
**Show more** and in the school admin console. For this deployment the category
was reported as **Anonymous Proxies**.

This document brainstorms what can trip that classification, records what is
already fixed, and lists the changes that code cannot make.

## How Securly decides

- **PageScan** reads the page title, metadata, visible text, and the shipped
  JavaScript/CSS, then assigns a category. Text-light pages can also be read
  from screenshots.
- **Proxy Unmasker** re-scans suspicious sites in multiple passes to find a
  proxy hidden behind educational content.
- **Domain Families** group proxies that share code.
- The school's policy blocks categories. **EdTech** is an always-allowed
  category; **Uncategorized** and shared PaaS hosts are commonly blocked too.
- The block is enforced against the hostname. `*.up.railway.app` and
  `*.onrender.com` hosts are categorized individually and often land in
  Uncategorized.

## Triggers found in this repository

| # | Signal | Where | Status |
| --- | --- | --- | --- |
| 1 | Hard-coded public CORS proxy used as the browser-git default (`https://cors.isomorphic-git.org`) | `artifacts/robotics-interview-dashboard/src/lib/codeGit.ts` | **Fixed.** Browser git now connects directly unless the team supplies a relay. |
| 2 | Legacy projects saving the old proxy under `gitConfig.corsProxy` | `artifacts/api-server/src/routes/code.ts` | **Fixed.** The old field is migrated, and the retired shared relay is dropped. |
| 3 | Public `/t/<alias>` short links that answer with an automatic 302 to any http(s) target | `artifacts/api-server/src/routes/tinyUrls.ts` | **Remaining.** This is an open redirect and the closest thing to the classic "short link" bypass service. |
| 4 | Optional user-supplied **Bridge URL** that relayers git traffic | `src/pages/CodeWorkspacePage.tsx`, `src/lib/codeGit.ts` | **Remaining, opt-in.** Blank by default, but any team can point it at a public relay. |
| 5 | Shared PaaS hostname (`*.up.railway.app`, `*.onrender.com`) or a new/uncategorized domain | deployment | **Remaining.** No code change can recategorize a host. |
| 6 | Chat/DM/channel product surface that a scanner can read as Chat/Social | `/chat`, public landing pages, `AGENTS.md` | **Possible misclassification.** Not the reported category, but it can affect future scans. |
| 7 | AI assistant and AI app builder | `/assistant`, `/custom-workspaces`, `AGENTS.md` | **Possible misclassification.** Not the reported category. |
| 8 | Third-party API hosts (Onshape, GitHub, Kilo, Tavily, Pollinations, supplier stores) | server-side calls and public image links | **Not proxies.** These are integrations, not anonymous relays. |

## What is not a trigger

Do not rewrite these:

- JavaScript `Proxy` (`new Proxy`, `Comlink.proxy`, `PDFPageProxy`,
  `isProxy`). That is a language/library API, not a network proxy.
- The word "bridge" in the custom-workspace `postMessage` channel or the
  error-page copy.
- Server-side `app.set("trust proxy", 1)`, `vite` dev proxies, and reverse
  proxy headers. They never ship to the browser as an anonymous proxy.
- The `cors` middleware. It controls response headers; it is not a relay.

## Recommended code follow-ups

1. Replace the `/t/<alias>` blind redirect with a small confirmation
   interstitial that shows the destination and links to it with
   `rel="noopener noreferrer nofollow"`, or restrict targets to an allowlist.
2. Keep the git bridge opt-in and label it as a self-hosted relay. Consider
   dropping saved public relay values on read.
3. Keep `SECURLY`-style hosts out of the bundle. The new
   `artifacts/api-server/src/lib/filterSafety.test.mjs` fails the suite if a
   known anonymous CORS proxy host is shipped in `src`, `public`, or
   `index.html`, or if browser git regains an implicit proxy default.

## What code cannot fix

The durable remedy is administrative:

1. In **Securly Filter → Policy Editor → Allow/Block → Category Lookup**, look
   up the blocked host and open **Show more** to see the actual category.
2. Use **Request category change** and submit the site as **EdTech** (or as the
   correct category), or **Allow** the host outright.
3. Re-host on a school-owned or already-allowed domain, ideally a custom
   domain instead of a shared PaaS subdomain.
4. Redeploy, then ask the school admin to re-scan and retry. A category change
   is not instant and the browser may cache the block.
