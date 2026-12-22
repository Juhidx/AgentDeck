export function analyticsHtml(source: string, script: string, style: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${source}; style-src ${source}; img-src ${source} data:;">
  <link rel="stylesheet" href="${style}">
  <title>Usage Analytics</title>
</head>
<body>
  <main>
    <header class="analytics-header">
      <h1>Usage Analytics</h1>
      <div class="analytics-actions">
        <span id="analytics-utilities"></span>
        <p id="status" role="status">Loading usage analytics…</p>
        <button id="refresh" type="button" disabled>Refresh</button>
        <button id="cancel" type="button" disabled>Pause indexing</button>
      </div>
    </header>
    <div id="providers" role="tablist" aria-label="Usage provider"></div>
    <div id="accounts" role="group" aria-label="Saved accounts" hidden></div>
    <p id="account-scope" hidden></p>
    <section id="provider-panel" role="tabpanel">
      <div id="view-tabs" role="tablist" aria-label="Usage time range" hidden></div>
      <section id="analytics-view"></section>
    </section>
  </main>
  <script type="module" src="${script}"></script>
</body>
</html>`;
}
