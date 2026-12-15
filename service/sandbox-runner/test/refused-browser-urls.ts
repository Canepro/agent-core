// ADR 0071 §6.3. The runner schema and the in-box driver both refuse these destinations.
export const refusedBrowserUrls = [
  "javascript:0", "data:,x", "file:/x", "view-source:x", "chrome:/x", "http://127.0.0.1:8081/",
  ...["%2e%2e/x", "x%2fy", "x%5cy", "a%00", "/x", "a\\b"].map(p => "http://127.0.0.1:8080/" + p),
];
