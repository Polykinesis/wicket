/**
 * Put the compiled stylesheet into a shadow root: as a constructed sheet where
 * the browser allows, which a page's `style-src` CSP does not govern, and as a
 * `<style>` element otherwise.
 */
export function adoptStyles(shadow: ShadowRoot, css: string): void {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    shadow.adoptedStyleSheets = [sheet];
  } catch {
    const style = document.createElement("style");
    style.textContent = css;
    shadow.append(style);
  }
}
