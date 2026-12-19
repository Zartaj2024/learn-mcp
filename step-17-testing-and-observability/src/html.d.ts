/**
 * Wrangler's `rules` turn each built widget into a text module (see
 * `wrangler.jsonc`). This declaration gives TypeScript the same view.
 */
declare module "*.html" {
  const html: string;
  export default html;
}
