import { join } from "node:path";
import {
  FILE_INBOX_ID, FILE_INBOX_LIST_LIMIT, FILE_INBOX_MAX_FILE_BYTES, FILE_INBOX_MAX_ROWS, FILE_INBOX_NODE, FILE_INBOX_SHA256,
  FILE_LIBRARY_ID, validInboxFilename, type FileTransfer, type LibraryFile,
} from "../shared/file-inbox.ts";
import { dataDir } from "../shared/paths.ts";
import * as teamFiles from "./team-files.ts";
import { readNodeFile } from "../shared/nodefile.ts";
import { resolveServerUrl } from "../shared/client.ts";
import {
  LocalFileError, fileDigest, libraryDestination, openOutboxStream, readOutboxFile, verifiedDestination,
} from "./file-inbox-local.ts";
import {
  FILES_ROOT as ROOT, FileCommandError, download, hubRequest, listInbox, receiveTransfer, utcTimestamp, validateTransfer, type HubRequest,
} from "./file-transfer.ts";

const LIBRARY = ROOT + "/library";
const USAGE = `usage: hub files send --to <node> -- <path>
       hub files inbox
       hub files receive <id>
       hub files status <id>
       hub files outbox
       hub files cancel <id>
       hub files put -- <path>
       hub files list
       hub files get <id>
       hub files remove <id>
${teamFiles.TEAM_FILE_USAGE}`;

export function connect(): HubRequest {
  const node = readNodeFile();
  if (!node?.token) throw new FileCommandError("Enroll this Hub node first.");
  return hubRequest(resolveServerUrl(), node.token);
}

function validateLibraryFile(data: unknown): LibraryFile {
  const file = data as Partial<LibraryFile> | null;
  if (!file || typeof file.id !== "string" || !FILE_LIBRARY_ID.test(file.id) ||
      typeof file.owner !== "string" || !FILE_INBOX_NODE.test(file.owner) ||
      typeof file.filename !== "string" || !validInboxFilename(file.filename) ||
      typeof file.size !== "number" || !Number.isInteger(file.size) || file.size < 0 || file.size > FILE_INBOX_MAX_FILE_BYTES ||
      typeof file.sha256 !== "string" || !FILE_INBOX_SHA256.test(file.sha256) || !utcTimestamp(file.created_at)) {
    throw new FileCommandError("Hub returned invalid shared file metadata.");
  }
  return file as LibraryFile;
}

async function uploadSource(request: HubRequest, path: string) {
  const { node } = await (await request("/v1/config")).json() as { node?: { protected_paths?: string[] } };
  if (!node) throw new FileCommandError("This node has no configuration for Hub file uploads.");
  return readOutboxFile(path, node.protected_paths ?? []);
}

async function send(request: HubRequest, recipient: string, path: string): Promise<void> {
  const { node } = await (await request("/v1/config")).json() as { node?: { protected_paths?: string[] } };
  if (!node) throw new FileCommandError("This node has no configuration for Hub file uploads.");
  // Streamed from the opened descriptor; the whole file is never read into memory.
  const source = openOutboxStream(path, node.protected_paths ?? []);
  let response: Response;
  try {
    response = await request(ROOT, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(source.size),
        "x-hub-file-recipient": recipient,
        "x-hub-file-name": encodeURIComponent(source.filename),
      },
      body: source.body,
    });
  } catch (error) {
    // A local read failure (the file changed) explains a failed upload better than the network error.
    source.abort();
    const local = source.failure();
    throw local instanceof LocalFileError ? local : error;
  }
  const filename = source.filename;
  const digest = await source.digest;
  const file = validateTransfer(await response.json());
  if (file.recipient !== recipient || file.filename !== filename || file.size !== source.size ||
      file.sha256 !== digest || file.received_at !== null) {
    throw new FileCommandError("Hub did not confirm the expected queued bytes.");
  }
  printStatus(file);
}

async function put(request: HubRequest, path: string): Promise<void> {
  const { filename, bytes } = await uploadSource(request, path);
  const response = await request(LIBRARY, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", "x-hub-file-name": encodeURIComponent(filename) },
    body: bytes,
  });
  const file = validateLibraryFile(await response.json());
  if (file.filename !== filename || file.size !== bytes.length || file.sha256 !== fileDigest(bytes)) {
    throw new FileCommandError("Hub did not confirm the expected shared file bytes.");
  }
  console.log(`${file.id} shared  ${file.size} B  ${file.filename}`);
}

async function listLibrary(request: HubRequest): Promise<void> {
  const data = await (await request(LIBRARY)).json() as { files?: unknown[] };
  if (!Array.isArray(data?.files) || data.files.length > FILE_INBOX_MAX_ROWS) {
    throw new FileCommandError("Hub returned an invalid library list.");
  }
  const files = data.files.map(validateLibraryFile);
  if (!files.length) console.log("Hub shared file library is empty.");
  for (const file of files) {
    console.log(`${file.id}  ${file.owner}  ${file.size} B  ${file.filename}`);
  }
}

async function get(request: HubRequest, id: string): Promise<void> {
  const path = LIBRARY + "/" + id;
  const file = validateLibraryFile(await (await request(path)).json());
  if (file.id !== id) throw new FileCommandError("Hub returned a different shared file ID.");
  const destination = libraryDestination(file);
  if (!verifiedDestination(destination, file)) await download(request, path, destination, file);
  console.log(`${file.id} verified and saved to ${destination} (SHA-256 ${file.sha256})`);
}

function printStatus(file: FileTransfer): void {
  if (file.received_at !== null) {
    console.log(`${file.id} received by ${file.recipient} at ${new Date(file.received_at).toISOString()} (SHA-256 ${file.sha256})`);
  } else {
    console.log(`${file.id} queued for ${file.recipient}; its Hub agent saves it to the inbox automatically`);
  }
}

async function receive(request: HubRequest, id: string): Promise<void> {
  printStatus((await receiveTransfer(request, id)).file);
}

export async function run(args: string[]): Promise<number> {
  const [verb, first, second, separator, source] = args;
  const betweenPeople = teamFiles.TEAM_FILE_VERBS.includes(verb ?? "");
  if ((args.length === 1 && ["help", "--help", "-h"].includes(verb!)) || (betweenPeople && args.length === 2 && ["--help", "-h"].includes(first!))) {
    console.log(USAGE);
    return 0;
  }
  const sending = verb === "send" && args.length === 5 && first === "--to" && !!second &&
    FILE_INBOX_NODE.test(second) && separator === "--" && !!source;
  const reading = (verb === "receive" || verb === "status" || verb === "cancel") && args.length === 2 && !!first && FILE_INBOX_ID.test(first);
  const listing = (verb === "inbox" || verb === "outbox") && args.length === 1;
  const putting = verb === "put" && args.length === 3 && first === "--" && !!second;
  const readingLibrary = (verb === "get" || verb === "remove") && args.length === 2 && !!first && FILE_LIBRARY_ID.test(first);
  const listingLibrary = verb === "list" && args.length === 1;
  if (!sending && !reading && !listing && !putting && !readingLibrary && !listingLibrary && !betweenPeople) {
    console.error(USAGE);
    return 2;
  }
  try {
    const request = connect();
    if (betweenPeople) return await teamFiles.run(args, request);
    if (sending) await send(request, second, source);
    else if (putting) await put(request, second);
    else if (listingLibrary) await listLibrary(request);
    else if (verb === "get") await get(request, first!);
    else if (verb === "remove") {
      const response = await request(LIBRARY + "/" + first, { method: "DELETE" });
      if (response.status !== 204) throw new FileCommandError("Hub did not confirm removal.");
      console.log(`${first} removed from the shared file library`);
    } else if (verb === "receive") await receive(request, first!);
    else if (verb === "cancel") {
      const response = await request(`${ROOT}/${first}`, { method: "DELETE" });
      if (response.status !== 204) throw new FileCommandError("Hub did not confirm the cancel.");
      console.log(`${first} cancelled; Hub deleted its queued copy`);
    } else if (verb === "outbox") {
      const { files } = await (await request(`${ROOT}/outbox`)).json() as { files?: unknown[] };
      if (!Array.isArray(files) || files.length > FILE_INBOX_LIST_LIMIT) throw new FileCommandError("Hub returned an invalid outbox list.");
      const outbox = files.map((entry) => ({ file: validateTransfer(entry), deliverable: (entry as { deliverable?: unknown }).deliverable !== false }));
      if (!outbox.length) console.log("No sent files are waiting for delivery.");
      for (const { file, deliverable } of outbox) {
        const note = deliverable ? "" : "  (recipient not currently allowed)";
        console.log(`${file.id}  queued  ${file.recipient}  ${file.size} B  ${file.filename}${note}`);
      }
    }
    else if (verb === "status") {
      const file = validateTransfer(await (await request(`${ROOT}/${first}/status`)).json());
      if (file.id !== first) throw new FileCommandError("Hub returned a different transfer ID.");
      printStatus(file);
    } else {
      const inbox = await listInbox(request);
      if (!inbox.length) console.log("Hub file inbox is empty.");
      else console.log(`The Hub agent saves queued files automatically to ${join(dataDir(), "inbox")}/<id>/<filename>. Use hub files receive <id> to fetch one now.`);
      for (const file of inbox) {
        const state = file.received_at === null ? "queued" : "received";
        console.log(`${file.id}  ${state}  ${file.sender}  ${file.size} B  ${file.filename}`);
      }
    }
    return 0;
  } catch (error) {
    if (error instanceof FileCommandError || error instanceof LocalFileError) console.error(error.message);
    else if ((error as NodeJS.ErrnoException).code === "EEXIST") console.error("The destination already exists. Retry to verify the saved bytes.");
    else console.error("Hub could not complete the file command. Check the selected file or the local Hub data directory.");
    return 1;
  }
}
