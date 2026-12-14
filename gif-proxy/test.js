// node test.js — checks the KLIPY URL is built safely and link previews stay on the public internet.
const assert = require("node:assert");
const http = require("node:http");
process.env.KLIPY_KEY = "k";
const { klipyURL, privateIP, publicURL, requestPinned, parsePreview } = require("./server.js");
const u = (q) => new URL(klipyURL(new URLSearchParams(q)));
assert.match(u("").pathname, /\/gifs\/trending$/);
assert.match(u("q=cat").pathname, /\/gifs\/search$/);
assert.equal(u("q=cat").searchParams.get("q"), "cat");
assert.equal(u("page=999").searchParams.get("page"), "50");
assert.equal(u("page=-3").searchParams.get("page"), "1");
assert.equal(u("cid=abc/../x?y").searchParams.get("customer_id"), "abcxy");
assert.equal(u("q=" + "a".repeat(300)).searchParams.get("q").length, 100);

for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"])
  assert.equal(privateIP(ip), true, ip);
for (const ip of ["8.8.8.8", "172.32.0.1", "2606:4700::1111"]) assert.equal(privateIP(ip), false, ip);

const p = parsePreview({ url: "https://ex.com/a/b", type: "text/html", html:
  `<head><title>Fallback</title><meta content="Hi &amp; bye" property="og:title"><meta property="og:image" content="/img.png">
   <meta name="description" content="Desc"></head>` });
assert.equal(p.title, "Hi & bye");
assert.equal(p.image, "https://ex.com/img.png");
assert.equal(p.description, "Desc");
assert.equal(p.site, "ex.com");
assert.equal(parsePreview({ url: "https://ex.com/x", type: "text/html", html: '<meta property="og:image" content="javascript:alert(1)">' }).image, "");

(async () => {
  for (const u of ["http://127.0.0.1/", "http://localhost/", "http://[::1]/", "http://169.254.169.254/latest", "file:///etc/passwd", "http://user:pw@ex.com/", "http://ex.com:8080/"])
    assert.equal(await publicURL(u), null, u);

  // Prove the outbound request uses the validated IP supplied by the resolver,
  // rather than doing a second DNS lookup for the hostname.
  const local = http.createServer((req, res) => {
    res.end(req.headers.host);
  });
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve));
  try {
    const port = local.address().port;
    const response = await requestPinned(new URL(`http://preview-test.invalid:${port}/`), [
      { address: "127.0.0.1", family: 4 },
    ]);
    assert.equal(response.status, 200);
    assert.equal(response.body.toString(), `preview-test.invalid:${port}`);
  } finally {
    await new Promise((resolve) => local.close(resolve));
  }
  console.log("ok");
})();
