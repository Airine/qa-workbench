import { createRoot } from "react-dom/client";
import { setNonce } from "get-nonce";
import App from "./App";
import "./theme.css";
import "./styles.css";

const nonce = document.querySelector<HTMLMetaElement>('meta[property="csp-nonce"]')?.nonce;
if (nonce) setNonce(nonce);
createRoot(document.getElementById("root")!).render(<App />);
