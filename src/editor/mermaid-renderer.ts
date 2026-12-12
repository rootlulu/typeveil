let mermaidModulePromise: Promise<typeof import('mermaid')> | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
let svgIdSeq = 1;

function loadMermaid(): Promise<typeof import('mermaid')> {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid');
  }
  return mermaidModulePromise;
}

export interface MermaidRenderResult {
  ok: boolean;
  svg: string;
  error?: string;
}

/**
 * Lazily imports Mermaid only when a `mermaid` fenced block exists.
 * Serializes `initialize + render` so concurrent diagrams or dark/light print renders never collide,
 * and enforces `securityLevel: 'strict'` locked via `secure` so document directives cannot downgrade it.
 */
export function renderMermaidDiagram(
  code: string,
  colorScheme: 'light' | 'dark',
  lockLightAppearance = false,
): Promise<MermaidRenderResult> {
  const trimmed = code.trim();
  if (!trimmed) {
    return Promise.resolve({ ok: true, svg: '' });
  }

  const effectiveSource = lockLightAppearance
    ? trimmed.replace(/%%\{[\s\S]*?\}%%/g, '').trim() || trimmed
    : trimmed;

  const task = renderQueue.then(async (): Promise<MermaidRenderResult> => {
    const id = `typeveil-mmd-${svgIdSeq++}`;
    try {
      const mod = await loadMermaid();
      const mermaid = mod.default ?? mod;
      const lockedKeys = [
        'secure',
        'securityLevel',
        'startOnLoad',
        'maxTextSize',
        'maxEdges',
        'suppressErrorRendering',
        'themeCSS',
        'themeVariables',
        'fontFamily',
        'htmlLabels',
        ...(lockLightAppearance ? ['theme'] : []),
      ];
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        secure: lockedKeys,
        htmlLabels: false,
        flowchart: { htmlLabels: false },
        theme: lockLightAppearance || colorScheme === 'light' ? 'neutral' : 'dark',
      });
      const { svg } = await mermaid.render(id, effectiveSource);
      cleanupMermaidTempDom(id);
      return { ok: true, svg };
    } catch (err) {
      cleanupMermaidTempDom(id);
      return {
        ok: false,
        svg: '',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  renderQueue = task.catch(() => {});
  return task;
}

function cleanupMermaidTempDom(id: string): void {
  if (typeof document === 'undefined') return;
  document.getElementById(id)?.remove();
  document.getElementById(`d${id}`)?.remove();
}
