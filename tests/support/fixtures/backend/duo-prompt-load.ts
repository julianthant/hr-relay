export const DUO_LOAD_SENTINEL = "fixture-private-duo-load-value";
export const DUO_LOAD_SCRIPT = `https://assets.example.invalid/${DUO_LOAD_SENTINEL}.js`;
const footer = "<footer>Secured by Duo</footer>";

export const DUO_LOAD_CASES = [
  { kind: "HTTP error", body: `<script src="${DUO_LOAD_SCRIPT}"></script>${footer}`, status: 503,
    expected: "Duo load: script HTTP 503; page error: no" },
  { kind: "transport failure", body: `<script src="${DUO_LOAD_SCRIPT}"></script>${footer}`, status: 0,
    expected: "Duo load: script transport failure; page error: no" },
  { kind: "page error", body: `<script>throw new Error("${DUO_LOAD_SENTINEL}")</script>${footer}`, status: 200,
    expected: "Duo load: no observed resource failure; page error: yes" },
  { kind: "clean footer", body: footer, status: 200,
    expected: "Duo load: no observed resource failure; page error: no" },
] as const;
