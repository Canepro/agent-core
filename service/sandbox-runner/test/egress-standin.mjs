// A stand-in for the egress gate's image in real-docker-egress.test.ts, until deploy/engine/egress.Dockerfile exists:
// it answers every CONNECT on port 3128 with a tunnel to port 18443 on its upstream network's .1 (the test machine),
// checks nothing and prints nothing. Test machines only.
import { connect, createServer } from "node:net";
import { argv } from "node:process";

const { upstreamSubnet } = JSON.parse(argv[2] ?? "{}");
const target = `${String(upstreamSubnet).split("/")[0].split(".").slice(0, 3).join(".")}.1`;
createServer((box) => {
  box.once("data", (head) => {
    if (!head.toString("latin1").startsWith("CONNECT ")) { box.destroy(); return; }
    const up = connect(18443, target, () => { box.write("HTTP/1.1 200 Connection established\r\n\r\n"); box.pipe(up).pipe(box); });
    up.on("error", () => { box.destroy(); });
    box.on("error", () => { up.destroy(); });
  });
}).listen(3128, "0.0.0.0");
