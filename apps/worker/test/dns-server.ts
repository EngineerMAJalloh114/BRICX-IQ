// A UDP DNS server for the domain-check tests (P6-06d, ADR 0086, DW3):
// node:dgram only, test-only, no dependency. One server per address (the
// worker needs two DISTINCT resolver addresses: 127.0.0.1 and 127.0.0.2
// on one port). Each answers TXT questions from its own table:
// - records: an answer of TXT records (each a list of chunks);
// - nodata: NOERROR with no answer; nxdomain: NXDOMAIN; servfail:
//   SERVFAIL; silent: no answer at all (the resolver times out).
// An unknown name is NXDOMAIN. Every question is counted by name, so a
// test can prove a refused input sent none (DW8). Answers stay under 512
// bytes (no truncation, no TCP).
import dgram from "node:dgram";

export type DnsAnswer =
  | { readonly records: readonly (readonly string[])[] }
  | "nodata"
  | "nxdomain"
  | "servfail"
  | "silent";

export interface TestDnsServer {
  readonly address: string;
  readonly port: number;
  /** Sets (or with undefined, clears) the answer for `name`. */
  set(name: string, answer: DnsAnswer | undefined): void;
  /** Questions received for `name` (all names when omitted). */
  queries(name?: string): number;
  close(): Promise<void>;
}

const TXT = 16;

/** The question's name (lower case) and the offset after QTYPE/QCLASS. */
function question(msg: Buffer): { name: string; type: number; end: number } {
  let offset = 12;
  const labels: string[] = [];
  for (;;) {
    const length = msg.readUInt8(offset);
    offset += 1;
    if (length === 0) break;
    labels.push(msg.toString("latin1", offset, offset + length));
    offset += length;
  }
  const type = msg.readUInt16BE(offset);
  return { name: labels.join(".").toLowerCase(), type, end: offset + 4 };
}

function reply(
  msg: Buffer,
  end: number,
  rcode: number,
  records: readonly (readonly string[])[],
): Buffer {
  const header = Buffer.alloc(12);
  msg.copy(header, 0, 0, 2);
  const rd = msg.readUInt8(2) & 0x01;
  header.writeUInt8(0x84 | rd, 2);
  header.writeUInt8(0x80 | rcode, 3);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(records.length, 6);
  const answers = records.map((chunks) => {
    const rdata = Buffer.concat(
      chunks.map((chunk) => {
        const bytes = Buffer.from(chunk, "utf8");
        return Buffer.concat([Buffer.from([bytes.length]), bytes]);
      }),
    );
    const fixed = Buffer.alloc(12);
    fixed.writeUInt16BE(0xc00c, 0);
    fixed.writeUInt16BE(TXT, 2);
    fixed.writeUInt16BE(1, 4);
    fixed.writeUInt32BE(30, 6);
    fixed.writeUInt16BE(rdata.length, 10);
    return Buffer.concat([fixed, rdata]);
  });
  return Buffer.concat([header, msg.subarray(12, end), ...answers]);
}

export async function startDnsServer(
  address: string,
  port = 0,
): Promise<TestDnsServer> {
  const table = new Map<string, DnsAnswer>();
  const counts = new Map<string, number>();
  const socket = dgram.createSocket("udp4");
  socket.on("message", (msg, from) => {
    let q: ReturnType<typeof question>;
    try {
      q = question(msg);
    } catch {
      return;
    }
    counts.set(q.name, (counts.get(q.name) ?? 0) + 1);
    const answer = table.get(q.name) ?? "nxdomain";
    if (answer === "silent") return;
    const out =
      answer === "nxdomain"
        ? reply(msg, q.end, 3, [])
        : answer === "servfail"
          ? reply(msg, q.end, 2, [])
          : answer === "nodata" || q.type !== TXT
            ? reply(msg, q.end, 0, [])
            : reply(msg, q.end, 0, answer.records);
    socket.send(out, from.port, from.address);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(port, address, () => {
      resolve();
    });
  });
  return {
    address,
    port: socket.address().port,
    set(name, answer) {
      if (answer === undefined) table.delete(name.toLowerCase());
      else table.set(name.toLowerCase(), answer);
    },
    queries(name) {
      if (name !== undefined) return counts.get(name.toLowerCase()) ?? 0;
      let total = 0;
      for (const n of counts.values()) total += n;
      return total;
    },
    close: () =>
      new Promise<void>((resolve) => {
        socket.close(() => {
          resolve();
        });
      }),
  };
}

/** Two servers on 127.0.0.1 and 127.0.0.2, one port. */
export async function startDnsPair(): Promise<[TestDnsServer, TestDnsServer]> {
  const first = await startDnsServer("127.0.0.1");
  const second = await startDnsServer("127.0.0.2", first.port);
  return [first, second];
}
