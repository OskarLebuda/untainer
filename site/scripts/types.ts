/** A page of the built site, as its own markup describes it. */
export interface BuiltPage {
  /** The page's path: `/` for the landing, otherwise without a trailing slash. */
  path: string;
  /** Its title, without the site's name. */
  title: string;
  /** Its description. */
  description: string;
}
