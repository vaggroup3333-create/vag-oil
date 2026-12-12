# VAG Oil: compact director design — TEST ONLY

This branch is a visual proposal, not a production deployment.

## Review

Open `director-compact-preview.html` in a browser. It is a self-contained demo
without business API calls. “Синий вариант / Текущий вид” compares the two styles.
Displayed financial values and product rows are fictional demo content.

## Application integration

- `app/director-compact.css` adds an opt-in director styling layer.
- `components/director-design-preview.tsx` enables the styling only when the
  URL contains `?design=compact`. Cashier paths are excluded.
- `app/layout.tsx` imports the stylesheet and preview component.
- “Вернуть обычный вид” removes the attribute and query parameter immediately.
- The component does not save settings, call business APIs or alter accounts,
  stock, documents, payments, roles, authentication or cash calculations.

## Source / deployment status

Prepared on GitHub `vaggroup3333-create/vag-oil` main commit
`69fcede429699533e304fc14c538f797b71721ef` (package version 0.67.16).
The VPS copy is not proven identical to this commit. Do not replace the
production application from this branch or reinstall its dependencies as a
way to apply this design.

Nothing from this branch has been installed on `15.235.242.37`.
Any later installation must first read the actually installed `app/layout.tsx`
and styles, then transfer only the reviewed visual changes to an isolated test
copy. Business code and production data are outside the scope of this design.

## Preview generation

The standalone preview embeds the current `app/globals.css`,
`app/appearance.css` and proposed `app/director-compact.css` into
`director-compact-preview.template.html` in place of `/* EMBED_STYLES */`.
It can be rebuilt without installing app dependencies.

No production credentials, databases or customer documents belong in this folder.

## Color revision

The proposed compact theme now uses royal blue (#2f63dc), a pale blue canvas,
deep blue headings and soft blue selected states. The original teal design
remains available through the comparison control in the standalone preview.

## Graphite-and-orange revision

The latest proposal uses a graphite sidebar, warm neutral workspace and burnt-orange
controls (#b65016). Open director-graphite-preview.html. The previous blue demo
remains available separately as director-blue-preview.html.

## Additional alternatives

Open director-color-options.html to compare burgundy, purple and full-dark
palettes. These are standalone visual proposals; the application stylesheet
remains the previously prepared graphite-and-orange option. No theme is installed
on the VPS. All choices and navigation are local to the demo.
