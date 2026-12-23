# EchoNote Design System & Semantic Token Reference

> **Version**: 2.1 (Phase 2 · Step B.7D)  
> **Status**: Restored Pre-B.7 Canonical Palette & Centralized  
> **Scope**: Global Design Tokens & Semantic Color Mappings

---

## 1. Canonical Color Tokens

| Token Name | Hex Code | Semantic Role | Recommended Foreground | Contrast Ratio |
| :--- | :--- | :--- | :--- | :--- |
| `brand-primary` / `--brand-primary` | `#5DA9FF` | Azure Blue (Primary Actions, Interactive Buttons, Brand Accent) | `#0F172A` / `text-slate-900` | **9.6:1** (AAA) |
| `brand-secondary` / `--brand-secondary` | `#D8F2FF` | Ice Blue (Secondary Surfaces, Hover Accents, Selected Pill Backgrounds) | `#0F172A` / `text-slate-900` | **15.2:1** (AAA) |
| `brand-accent` / `--brand-accent` | `#D7B6FF` | Soft Lavender (AI Intelligence Accent, Bookmarks, Strategic Tags) | `#0F172A` / `text-slate-900` | **11.4:1** (AAA) |
| `brand-background` / `--brand-background` | `#F4F5F7` | Cloud Gray (Primary Neutral Canvas Background) | `#0F172A` / `text-slate-900` | **17.2:1** (AAA) |
| `brand-divider` / `--brand-divider` | `#E2E8F0` | Light Gray Divider (Borders, Dividers, Card Outlines) | N/A (Structural) | N/A |
| `brand-surface` / `--brand-surface` | `#FFFFFF` | Pure White Elevated Cards, Modal Dialogs, Input Controls | `#0F172A` | **18.6:1** (AAA) |

---

## 2. Status & Feedback Tokens

| State | Hex Code | Utility Class | Recommended Foreground |
| :--- | :--- | :--- | :--- |
| **Success** | `#68E3B7` | `bg-brand-success` / `text-brand-success` | `#0F172A` (on 500) / `#107C57` (text) |
| **Warning** | `#F59E0B` | `bg-brand-warning` / `text-brand-warning` | `#92400E` (on 50), `#0F172A` (on 500) |
| **Danger** | `#EF4444` | `bg-brand-danger` / `text-brand-danger` | `#991B1B` (on 50), `#FFFFFF` (on 500) |
| **Info** | `#3B82F6` | `bg-brand-info` / `text-brand-info` | `#1E40AF` (on 50), `#FFFFFF` (on 500) |

---

## 3. Shell & Surface Guidelines

1. **Navigation Sidebar Shell**:
   - Background: Dark Corporate Navy `#1B2A4E`.
   - Text & Headings: `text-white` with secondary muted opacity (`text-white/60`, `text-white/40`).
   - Active Indicators: `bg-[#5DA9FF]/20` with `text-[#5DA9FF]` or Ice Blue surface highlights.
2. **Topbar Surface**:
   - Background: Translucent elevated card `bg-white/95 backdrop-blur-md`.
   - Borders: `border-brand-divider` (`#E2E8F0`).
   - Search Background: `bg-slate-50` or `bg-brand-background` (`#F4F5F7`).
3. **Buttons & Actions**:
   - Primary: `bg-brand-primary text-slate-900 font-bold hover:bg-blue-400` (Light Azure Blue must ALWAYS be paired with dark slate text to satisfy WCAG AA 4.5:1+ contrast).
   - Accent / Highlight: `bg-amber-400 text-slate-900 hover:bg-amber-300` (Plan upgrades, popular tier pills).
   - Secondary / Neutral: `bg-slate-100 text-slate-700 hover:bg-slate-200 border border-slate-200`.

---

## 4. Typography & Fonts

- **Primary Sans-Serif**: `Inter, system-ui, -apple-system, sans-serif`
  - Font weights: 400 (Regular), 500 (Medium), 600 (Semi-Bold), 700 (Bold).
- **Monospace Direction**: `'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`
  - Used for code snippets, IDs, session timestamps, and telemetry.

---

## 5. Architectural Invariant

- **Zero Broad Overrides**:
  - Never write broad global `!important` rules targeting generic utility classes in HTML or CSS entry points.
  - Rely exclusively on Tailwind theme tokens (`brand.*`) and scoped CSS classes.
