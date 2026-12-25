import { useEffect, useState } from "react";
import { forgetGeminiKey, geminiKey, rateLimited, saveGeminiKey } from "./local/gemini";

/** Enter, or remove, the reader's own Gemini key (server-less site only). */
export function AiSetup({ onDone }: { onDone?: () => void }) {
  const [has, setHas] = useState(() => !!geminiKey());
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  if (has)
    return (
      <>
        <ul className="status">
          <li className={rateLimited() ? "warn" : "ok"}>{rateLimited() ? "Gemini: free limit reached, try again in a minute" : "Gemini is ready"}</li>
        </ul>
        <p className="muted small">When you ask for an answer, the passage and your question go to Google. Answers are saved on this device.</p>
        <div className="connect-actions">
          <button
            className="btn"
            onClick={() => {
              if (!confirm("Forget the Gemini key on this device? Saved answers stay.")) return;
              forgetGeminiKey();
              setHas(false);
            }}
          >
            Remove key
          </button>
          {onDone && (
            <button className="btn" onClick={onDone}>
              Close
            </button>
          )}
        </div>
      </>
    );

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      await saveGeminiKey(typed);
      setTyped("");
      setHas(true);
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="ai-setup" onSubmit={submit}>
      <p className="muted small">
        Word meanings in context, explain, translate, Ask and recaps use Google’s Gemini with your own free key.{" "}
        <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">
          Get a key
        </a>
      </p>
      <label htmlFor="gemini-key">Gemini key</label>
      <input id="gemini-key" type="password" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
      <p className="muted small">
        The key is saved in this browser and sent only to Google. The passages you ask about go to Google too, and on the free plan Google may
        use them to improve its products.
      </p>
      {err && <p className="err-text">{err}</p>}
      <div className="connect-actions">
        <button className="btn primary" disabled={busy || !typed.trim()}>
          {busy ? "Checking…" : "Save key"}
        </button>
        {onDone && (
          <button type="button" className="btn" onClick={onDone}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

export function AiDialog({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [onClose]);
  return (
    <div className="scrim centered" onClick={onClose}>
      <div className="welcome connect" role="dialog" aria-label="AI answers" onClick={(e) => e.stopPropagation()}>
        <h3>AI answers</h3>
        <AiSetup onDone={onClose} />
      </div>
    </div>
  );
}
