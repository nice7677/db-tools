import { useStore } from "../../store";

/** Copies text; falls back to a hidden textarea where the async clipboard API is unavailable or refused. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const prev = document.activeElement as HTMLElement | null;
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      prev?.focus?.();
      if (ok) return true;
    } catch { /* fall through */ }
    useStore.getState().notify("error", "Copy failed", "The clipboard is not available.");
    return false;
  }
}
