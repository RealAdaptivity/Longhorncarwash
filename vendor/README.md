Outside code the site uses, kept here at a fixed version so it can't change
without a commit and still loads offline. Both are the browser builds from npm:

- `chart-4.6.4.min.js`: `chart.js@4.6.4`, `dist/chart.umd.min.js` (source-map line removed)
- `supabase-js-2.121.0.js`: `@supabase/supabase-js@2.121.0`, `dist/umd/supabase.js`

To update one: add the new file, change the `<script>` tag in `index.html` and
`CORE_ASSETS` in `sw.js`, bump `CACHE_NAME`, and delete the old file.
