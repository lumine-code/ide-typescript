const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { LiveLspClient, fileUri } = require("../../spec/helpers/live-lsp-client");

let main;

const registerAdapter = () => {
  let adapter;
  const disposable = main.consumeIde({
    registerAdapter(registered) {
      adapter = registered;
      return { dispose() {} };
    },
  });
  return { adapter, disposable };
};

describe("ide-typescript bundled server", () => {
  let adapter, client, disposable, rootPath;

  beforeEach(
    async () => {
      rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-typescript-live-"));
      main = (await lumine.packages.activatePackage("ide-typescript")).mainModule;
      ({ adapter, disposable } = registerAdapter());
      client = new LiveLspClient(adapter, rootPath);
    },
    { timeout: 30000 },
  );

  afterEach(
    async () => {
      await client.stop();
      disposable.dispose();
      lumine.config.unset("ide-typescript.implicitProjectConfiguration.checkJs");
      await lumine.packages.deactivatePackage("ide-typescript");
      // Windows can retain the native process's working-directory handle briefly.
      await fs.promises.rm(rootPath, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    },
    { timeout: 30000 },
  );

  it(
    "serves JavaScript with the project's compiler options and pull diagnostics",
    { timeout: 30000 },
    async () => {
      fs.writeFileSync(
        path.join(rootPath, "jsconfig.json"),
        JSON.stringify({
          compilerOptions: { checkJs: true, target: "ES2022" },
          include: ["*.js"],
        }),
      );
      const { capabilities } = await client.start();
      assert.equal(capabilities.completionProvider.resolveProvider, true);
      assert.equal(capabilities.documentFormattingProvider, true);
      assert.equal(capabilities.renameProvider.prepareProvider, true);
      assert.equal(capabilities.semanticTokensProvider.full, true);

      const uri = fileUri(path.join(rootPath, "example.js"));
      client.open(uri, "javascript", '/** @type {number} */\nconst answer = "wrong";\nanswer.toF');
      const diagnostics = (
        await client.request("textDocument/diagnostic", {
          textDocument: { uri },
        })
      ).items;
      assert.equal(
        diagnostics.some(({ code }) => code === 2322),
        true,
      );

      const completion = await client.request("textDocument/completion", {
        textDocument: { uri },
        position: { line: 2, character: 10 },
      });
      const items = Array.isArray(completion) ? completion : completion.items;
      assert.ok(items.map(({ label }) => label).includes("toFixed"));
    },
  );

  it(
    "finds symbols in two independently activated configured projects",
    { timeout: 30000 },
    async () => {
      const projectFiles = [];
      for (const [directory, name] of [
        ["alpha", "SearchableAlpha"],
        ["beta", "SearchableBeta"],
      ]) {
        const projectPath = path.join(rootPath, directory);
        fs.mkdirSync(projectPath);
        fs.writeFileSync(
          path.join(projectPath, "tsconfig.json"),
          JSON.stringify({ compilerOptions: { target: "ES2020" }, files: ["source.ts"] }),
        );
        const filePath = path.join(projectPath, "source.ts");
        const text = `export function ${name}() { return 1; }`;
        fs.writeFileSync(filePath, text);
        projectFiles.push({ uri: fileUri(filePath), text });
      }
      await client.start();
      for (const { uri, text } of projectFiles) {
        client.open(uri, "typescript", text);
        await client.request("textDocument/documentSymbol", { textDocument: { uri } });
      }
      const found = await client.request("workspace/symbol", { query: "Searchable" });
      assert.deepEqual(found.map(({ name }) => name).sort(), ["SearchableAlpha", "SearchableBeta"]);
      const locationKey = (uri) => main.pathKey(main.uriToPath(uri));
      assert.deepEqual(
        found.map(({ location }) => locationKey(location.uri)).sort(),
        projectFiles.map(({ uri }) => locationKey(uri)).sort(),
      );
    },
  );

  it(
    "resolves an auto-import using the native import preferences",
    { timeout: 30000 },
    async () => {
      fs.writeFileSync(
        path.join(rootPath, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { target: "ES2022", module: "nodenext" },
          include: ["*.ts"],
        }),
      );
      fs.writeFileSync(
        path.join(rootPath, "helpers.ts"),
        "export function greetFriendly(name: string) { return name; }\n",
      );
      fs.writeFileSync(path.join(rootPath, "entry.ts"), "greetFr");
      lumine.config.set("ide-typescript.preferences.quoteStyle", "single");
      await client.start();
      const uri = fileUri(path.join(rootPath, "entry.ts"));
      client.open(uri, "typescript", "greetFr");
      const completion = await client.request("textDocument/completion", {
        textDocument: { uri },
        position: { line: 0, character: 7 },
      });
      const item = (Array.isArray(completion) ? completion : completion.items).find(
        (entry) => entry.label === "greetFriendly",
      );
      assert.notEqual(item, undefined);
      const resolved = await client.request("completionItem/resolve", item);
      assert.equal(
        resolved.additionalTextEdits.some((edit) => /from '\.\/helpers'/.test(edit.newText)),
        true,
      );
    },
  );

  it(
    "renames a declaration and its call through the standard LSP request",
    { timeout: 30000 },
    async () => {
      fs.writeFileSync(
        path.join(rootPath, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { target: "ES2022" },
          include: ["*.ts"],
        }),
      );
      const uri = fileUri(path.join(rootPath, "rename.ts"));
      const text = "function oldName(value: number) { return value; }\noldName(1);\n";
      await client.start();
      client.open(uri, "typescript", text);
      const edit = await client.request("textDocument/rename", {
        textDocument: { uri },
        position: { line: 0, character: 12 },
        newName: "newName",
      });
      const edits = Object.values(edit.changes || {})
        .flat()
        .concat((edit.documentChanges || []).flatMap((change) => change.edits || []));
      assert.equal(edits.filter((change) => change.newText === "newName").length, 2);
    },
  );

  it(
    "updates diagnostics after unsaved edits and restarts without an orphaned wrapper",
    { timeout: 30000 },
    async () => {
      fs.writeFileSync(
        path.join(rootPath, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { strict: true, target: "ES2022" },
          include: ["*.ts"],
        }),
      );
      const uri = fileUri(path.join(rootPath, "changed.ts"));
      await client.start();
      client.open(uri, "typescript", 'const value: number = "wrong";\n');
      assert.equal(
        (await client.request("textDocument/diagnostic", { textDocument: { uri } })).items.some(
          (item) => item.code === 2322,
        ),
        true,
      );
      await client.connection.sendNotification("textDocument/didChange", {
        textDocument: { uri, version: 2 },
        contentChanges: [{ text: "const value: number = 1;\n" }],
      });
      assert.equal(
        (await client.request("textDocument/diagnostic", { textDocument: { uri } })).items.some(
          (item) => item.code === 2322,
        ),
        false,
      );
      const first = client.child;
      await client.stop();
      assert.equal(client.shutdownError, undefined);
      assert.equal(client.forcedStop, undefined);
      assert.equal(first.signalCode, null);
      // Native TypeScript 7 reports its own cancellation as exit 1 after a valid
      // shutdown: https://github.com/microsoft/TypeScript/issues/64742.
      // Accept only that exact upstream result, never a timeout or forced kill.
      assert.equal(
        first.exitCode === 0 || (first.exitCode === 1 && /^context canceled$/m.test(client.stderr)),
        true,
        client.stderr,
      );
      client = new LiveLspClient(adapter, rootPath);
      await client.start();
      assert.notEqual(client.child.pid, first.pid);
      client.open(uri, "typescript", "export const restarted = 1;\n");
      const symbols = await client.request("textDocument/documentSymbol", {
        textDocument: { uri },
      });
      assert.ok(symbols.map((symbol) => symbol.name).includes("restarted"));
    },
  );
});
