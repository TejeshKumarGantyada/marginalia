import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import Library from "./Library";
import Reader from "./Reader";
import Vocab from "./Vocab";
import { registerServiceWorker } from "./offline";
import "./styles.css";

registerServiceWorker();

function useHash() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => setHash(location.hash);
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return hash;
}

function App() {
  const hash = useHash();
  if (hash.startsWith("#/vocab")) return <Vocab />;
  const m = hash.match(/^#\/book\/([\w-]+)(?:\/at\/(\d+)\/(\d+))?/);
  if (m) {
    const jump = m[2] !== undefined ? { chapter: +m[2], seq: +m[3] } : undefined;
    return <Reader key={m[0]} bookId={m[1]} jump={jump} />;
  }
  return <Library />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
