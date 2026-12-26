const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { serverContext } = require("../../spec/helpers/server-context");
const idePath = lumine.packages.resolvePackagePath("ide");
const Manager = require(path.join(idePath, "lib", "language-server-manager"));
const ServerSession = require(path.join(idePath, "lib", "server-session"));

describe("TypeScript Windows file identity", () => {
  let manager, session, rootPath, editors, registration;

  beforeEach(
    async () => {
      if (process.platform !== "win32") return;

      editors = [];
      rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-typescript-alias-"));
      fs.writeFileSync(path.join(rootPath, "main.js"), "const value = 1;\nvalue;\n");
      const main = (await lumine.packages.activatePackage("ide-typescript")).mainModule;
      await lumine.packages.activatePackage("language-javascript");
      let adapter;
      registration = main.consumeIde({
        registerAdapter(value) {
          adapter = value;
          return { dispose() {} };
        },
      });
      manager = new Manager();
      const launch = await adapter.resolveServer(serverContext({ rootPath }));
      session = new ServerSession(manager, adapter, rootPath, launch);
      await session.start();
    },
    { timeout: 30000 },
  );

  afterEach(
    async () => {
      if (process.platform !== "win32") return;
      for (const editor of editors) editor.destroy();
      await session?.stop();
      await manager?.deactivate();
      registration?.dispose();
      await lumine.packages.deactivatePackage("ide-typescript");
      await fs.promises.rm(rootPath, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    },
    { timeout: 30000 },
  );

  async function open(name) {
    const editor = lumine.workspace.buildTextEditor();
    editors.push(editor);
    editor.getBuffer().setPath(path.join(rootPath, name));
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
    editor.setText("const value = 1;\nvalue;\n");
    await session.openEditor(editor);
    return editor;
  }

  const references = (editor) =>
    session.request("textDocument/references", {
      textDocument: { uri: pathToFileURL(editor.getPath()).href },
      position: { line: 0, character: 7 },
      context: { includeDeclaration: true },
    });

  it(
    "keeps references available after a differently cased preview closes",
    { timeout: 30000 },
    async (t) => {
      if (process.platform !== "win32") {
        return t.skip("TypeScript folds file path case on Windows.");
      }
      const original = await open("main.js");
      assert.equal((await references(original)).length, 2);
      const preview = await open("Main.js");
      assert.equal((await references(preview)).length, 2);
      preview.destroy();
      assert.equal((await references(original)).length, 2);
    },
  );

  it(
    "keeps the differently cased preview available after the original closes",
    { timeout: 30000 },
    async (t) => {
      if (process.platform !== "win32") {
        return t.skip("TypeScript folds file path case on Windows.");
      }
      const original = await open("main.js");
      const preview = await open("Main.js");
      assert.equal((await references(preview)).length, 2);
      original.destroy();
      assert.equal((await references(preview)).length, 2);
    },
  );

  it(
    "synchronizes the requested alias when its unsaved text differs",
    { timeout: 30000 },
    async (t) => {
      if (process.platform !== "win32") {
        return t.skip("TypeScript folds file path case on Windows.");
      }
      const original = await open("main.js");
      const preview = await open("Main.js");
      preview.setText("const value = 1;\nvalue;\nvalue;\n");
      assert.equal((await references(preview)).length, 3);
      assert.equal((await references(original)).length, 2);
      original.destroy();
      assert.equal((await references(preview)).length, 3);
    },
  );
});
