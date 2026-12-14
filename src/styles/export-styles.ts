import { sanitizeExportStylesheetText } from '../bridge/tauri-api';
import type { BuiltinThemeName } from '../store/doc-session';
import documentTypographyCss from './document-typography.css?raw';
import githubThemeCss from './themes/github.css?raw';
import lapisThemeCss from './themes/lapis.css?raw';
import newsprintThemeCss from './themes/newsprint.css?raw';
import nightThemeCss from './themes/night.css?raw';
import nordThemeCss from './themes/nord.css?raw';
import vueThemeCss from './themes/vue.css?raw';

const BUILTIN_THEME_CSS: Record<BuiltinThemeName, string> = {
  github: githubThemeCss,
  newsprint: newsprintThemeCss,
  vue: vueThemeCss,
  lapis: lapisThemeCss,
  night: nightThemeCss,
  nord: nordThemeCss,
};

/**
 * Builds clean, self-contained stylesheet text for standalone HTML export:
 * includes ONLY the active built-in theme variables, shared document typography,
 * and optional screen-isolated custom theme CSS (zero desktop chrome or KaTeX font bloat).
 */
export function buildExportStylesheetText(builtinTheme: BuiltinThemeName): string {
  const chunks: string[] = [
    BUILTIN_THEME_CSS[builtinTheme] ?? githubThemeCss,
    documentTypographyCss,
  ];
  const customStyleEl =
    typeof document !== 'undefined'
      ? document.getElementById('typeveil-custom-theme-style')
      : null;
  const customCss = customStyleEl?.textContent?.trim();
  if (customCss) {
    chunks.push(`@media screen {\n${customCss}\n}`);
  }
  return sanitizeExportStylesheetText(chunks.join('\n\n'));
}
