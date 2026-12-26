const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { serverContext } = require("../../spec/helpers/server-context");

let main, server;
const registerAdapter = () => {
  let adapter;
  const disposable = main.consumeIde({
    registerAdapter(value) {
      adapter = value;
      return { dispose() {} };
    },
  });
  return { adapter, disposable };
};

describe("ide-typescript native server", () => {
  let adapter, disposable;
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-typescript")).mainModule;
    server = require("../../lib/server");
    ({ adapter, disposable } = registerAdapter());
  });
  afterEach(async () => {
    disposable.dispose();
    await lumine.packages.deactivatePackage("ide-typescript");
  });

  it("launches the native compiler directly with the LSP stdio transport", async () => {
    const launch = await server.resolveServer(serverContext({ rootPath: specDirectory }), "");
    assert.equal(
      launch.command,
      server.nativeExecutable(require.resolve("typescript/package.json")),
    );
    assert.notEqual(launch.command, process.execPath);
    assert.deepEqual(launch.args, ["--lsp", "--stdio"]);
    assert.equal(launch.cwd, specDirectory);
    assert.equal(launch.transport, "stdio");
    assert.equal(launch.env?.ELECTRON_RUN_AS_NODE, undefined);
  });

  it("selects an explicit native executable before reading a managed installation", async () => {
    const getManagedServer = mock.fn(() => {
      throw new Error("Corrupt installation");
    });
    const launch = await server.resolveServer(
      serverContext({ getManagedServer }),
      process.execPath,
    );
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, ["--lsp", "--stdio"]);
    assert.equal(getManagedServer.mock.callCount(), 0);
  });

  it("resolves the platform binary from the selected managed compiler generation", async () => {
    const manifest = require.resolve("typescript/package.json");
    const { version } = require(manifest);
    const launch = await server.resolveServer(
      serverContext({ managedServer: { modulePath: manifest, version } }),
      "",
    );
    assert.equal(launch.command, server.nativeExecutable(manifest));
    assert.equal(launch.version, version);
  });

  it("reports a corrupt managed install before considering the bundled compiler", async () => {
    await assert.rejects(
      server.resolveServer(
        serverContext({
          getManagedServer: () => {
            throw new Error("Corrupt installation");
          },
        }),
        "",
      ),
      { message: "Corrupt installation" },
    );
  });

  it("preserves an unavailable selection as null", async () => {
    const resolver = { select: mock.fn(async () => null) };
    assert.equal(await server.resolveServer({ rootPath: specDirectory, resolver }, ""), null);
  });

  it("registers native installation, project sessions and the standard workspace-symbol path", () => {
    assert.equal(adapter.id, "ide-typescript");
    assert.deepEqual(adapter.grammarScopes, [
      "source.js",
      "source.js.jsx",
      "source.ts",
      "source.tsx",
    ]);
    assert.equal(adapter.caseSensitiveFileNames, process.platform !== "win32");
    assert.equal(adapter.sessionScope, "project-root");
    assert.deepEqual(adapter.settingsKeyPaths, ["ide-typescript"]);
    assert.deepEqual(adapter.restartKeyPaths, ["ide-typescript.serverPath"]);
    assert.equal(adapter.bundledServer, true);
    assert.equal(adapter.installServer, server.installServer);
    assert.equal(adapter.latestServerVersion, server.latestServerVersion);
    assert.equal(adapter.searchWorkspaceSymbols, undefined);
    assert.equal(adapter.handleServerRequest, undefined);
  });

  it("uses pull diagnostics supported by the language-server client", () => {
    assert.deepEqual(adapter.getInitializationOptions(), { disablePushDiagnostics: true });
  });

  it("uses the native configuration sections and includes all activated projects in symbol search", () => {
    const settings = adapter.getSettings();
    assert.deepEqual(Object.keys(settings), ["js/ts", "typescript", "javascript", "editor"]);
    assert.deepEqual(settings["js/ts"].workspaceSymbols, {
      scope: "allOpenProjects",
      excludeLibrarySymbols: true,
    });
    assert.deepEqual(settings["js/ts"].suggest, {
      autoImports: true,
      includeCompletionsForImportStatements: true,
    });
    assert.deepEqual(adapter.getWorkspaceConfiguration("js/ts"), settings["js/ts"]);
    assert.deepEqual(adapter.getWorkspaceConfiguration(), settings);
    assert.equal(adapter.getWorkspaceConfiguration("constructor"), undefined);
    assert.equal(adapter.getWorkspaceConfiguration("__proto__"), undefined);
  });

  it("maps import style to the native preferences rather than tsserver initialization", () => {
    lumine.config.set("ide-typescript.preferences.quoteStyle", "single");
    lumine.config.set("ide-typescript.preferences.importModuleSpecifier", "relative");
    lumine.config.set("ide-typescript.preferences.autoImportFileExcludePatterns", [
      "**/internal/**",
    ]);
    const preferences = adapter.getSettings()["js/ts"].preferences;
    assert.equal(preferences.quoteStyle, "single");
    assert.equal(preferences.importModuleSpecifier, "relative");
    assert.deepEqual(preferences.autoImportFileExcludePatterns, ["**/internal/**"]);
  });

  it("uses the native inlay-hint configuration and inverts suppression switches", () => {
    lumine.config.set("ide-typescript.inlayHints.parameterNames", "literals");
    lumine.config.set("ide-typescript.inlayHints.parameterNamesWhenArgumentMatches", true);
    lumine.config.set("ide-typescript.inlayHints.functionReturnTypes", true);
    const hints = adapter.getSettings()["js/ts"].inlayHints;
    assert.deepEqual(hints.parameterNames, {
      enabled: "literals",
      suppressWhenArgumentMatchesName: false,
    });
    assert.equal(hints.functionLikeReturnTypes.enabled, true);
    assert.equal(hints.variableTypes.enabled, false);
    assert.equal(hints.variableTypes.suppressWhenTypeMatchesName, true);
  });

  it("updates code-lens, locale and automatic-type-acquisition preferences", () => {
    lumine.config.set("ide-typescript.codeLens.references", true);
    lumine.config.set("ide-typescript.locale", "de");
    lumine.config.set("ide-typescript.disableAutomaticTypeAcquisition", true);
    const settings = adapter.getSettings()["js/ts"];
    assert.equal(settings.referencesCodeLens.enabled, true);
    assert.equal(settings.locale, "de");
    assert.equal(settings.tsserver.automaticTypeAcquisition.enabled, false);
  });

  it("removes controls for the retired Node tsserver implementation", () => {
    const { configSchema, dependencies } = require("../../package.json");
    assert.deepEqual(dependencies, { typescript: "7.1.2" });
    for (const name of [
      "tsserver",
      "completeFunctionCalls",
      "ignoredDiagnosticCodes",
      "implicitProjectConfiguration",
    ])
      assert.equal(configSchema[name], undefined);
    assert.equal(configSchema.features.properties.callHierarchy.default, true);
    assert.equal(configSchema.preferences.properties.maximumHoverLength, undefined);
    assert.equal(configSchema.preferences.properties.includePackageJsonAutoImports, undefined);
  });

  it("answers editor formatting configuration from the requested document", async (t) => {
    const filePath = path.join(specDirectory, "fixture.ts");
    const editor = await lumine.workspace.open(filePath);
    editor.setTabLength(3);
    editor.setSoftTabs(false);
    const uri = pathToFileURL(filePath).href;
    const resource =
      process.platform === "win32"
        ? uri.toLowerCase().replace(/^file:\/\/\/([a-z]):/, "file:///$1%3A")
        : uri;
    const allEditors = t.mock.method(lumine.workspace, "getTextEditors");
    const lookup = t.mock.method(lumine.workspace, "getTextEditorsForPath");
    for (let index = 0; index < 12; index++) {
      assert.deepEqual(adapter.getWorkspaceConfiguration("editor", resource), {
        tabSize: 3,
        insertSpaces: false,
      });
    }
    assert.equal(lookup.mock.callCount(), 12);
    assert.equal(allEditors.mock.callCount(), 0);
  });

  it("uses editor defaults for malformed resources and closed files", () => {
    lumine.config.set("editor.tabLength", 8);
    for (const uri of ["file://[", "file:///invalid%ZZ.ts", {}, "untitled:test.ts"]) {
      assert.equal(main.uriToPath(uri), null);
      assert.equal(main.formattingOptions(uri).tabSize, 8);
    }
    assert.equal(
      adapter.getWorkspaceConfiguration("editor", "file:///nowhere/absent.ts").tabSize,
      8,
    );
  });

  it("honors explicitly requested foreign platform rules for server-canonicalized URIs", (t) => {
    assert.equal(main.uriToPath("file:///c%3A/Project/example.ts"), "c:\\Project\\example.ts");
    assert.equal(
      main.pathKey("C:\\Project\\example.ts", "win32"),
      main.pathKey("c:/Project/example.ts", "win32"),
    );
    assert.notEqual(
      main.pathKey("/Project/Example.ts", "linux"),
      main.pathKey("/Project/example.ts", "linux"),
    );
    const platform = process.platform === "win32" ? "linux" : "win32";
    const filePath = platform === "win32" ? "C:\\Project\\example.ts" : "/Project/example.ts";
    const uri =
      platform === "win32" ? "file:///c%3A/Project/example.ts" : "file:///Project/example.ts";
    lumine.config.set("editor.tabLength", 5);
    const nativeLookup = t.mock.method(lumine.workspace, "getTextEditorsForPath", () => {});
    const getTextEditorsResult = [
      {
        getPath: () => filePath,
        getTabLength: () => 7,
        getSoftTabs: () => false,
      },
    ];
    t.mock.method(lumine.workspace, "getTextEditors", () => getTextEditorsResult);
    assert.deepEqual(main.formattingOptions(uri, platform), {
      tabSize: 7,
      insertSpaces: false,
    });
    if (platform === "linux")
      assert.equal(main.formattingOptions(uri.toLowerCase(), platform).tabSize, 5);
    assert.equal(nativeLookup.mock.callCount(), 0);
  });

  describe("native platform package validation", () => {
    let directory;
    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), "ide-ts-native-"));
    });
    afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
    it("rejects a classic TypeScript SDK instead of launching a Node tsserver", () => {
      const manifest = path.join(directory, "package.json");
      fs.writeFileSync(manifest, JSON.stringify({ name: "typescript", version: "6.0.3" }));
      assert.throws(() => server.nativeExecutable(manifest), { message: /native TypeScript 7/ });
    });
    it("rejects a compiler with no published binary for the selected platform", () => {
      const manifest = path.join(directory, "package.json");
      fs.writeFileSync(manifest, JSON.stringify({ name: "typescript", version: "7.0.2" }));
      assert.throws(() => server.nativeExecutable(manifest), { message: /no native server/ });
    });
    it("rejects a platform binary left over from a different compiler generation", () => {
      const dependency = "@typescript/typescript-" + process.platform + "-" + process.arch;
      const packageDirectory = path.join(directory, "node_modules", dependency);
      fs.mkdirSync(packageDirectory, { recursive: true });
      fs.writeFileSync(
        path.join(packageDirectory, "package.json"),
        JSON.stringify({ version: "7.0.1" }),
      );
      const manifest = path.join(directory, "package.json");
      fs.writeFileSync(
        manifest,
        JSON.stringify({
          name: "typescript",
          version: "7.0.2",
          optionalDependencies: { [dependency]: "7.0.2" },
        }),
      );
      assert.throws(() => server.nativeExecutable(manifest), { message: /does not match/ });
    });
  });

  describe("managed native compiler installation", () => {
    let api, signal;
    beforeEach(() => {
      signal = new AbortController().signal;
      api = {
        signal,
        npmPackageLatestVersion: mock.fn(async () => "7.0.2"),
        npmInstallPackage: mock.fn(async () => {}),
        npmPackageInstalledVersion: mock.fn(() => "7.0.2"),
        setServerInstallationStatus: mock.fn(),
      };
    });
    it("installs with npm so optional platform binaries are materialized", async () => {
      const result = await server.installServer({
        storagePath: specDirectory,
        version: "7.0.2",
        api,
        signal,
      });
      assert.deepEqual(
        api.npmInstallPackage.mock.calls.map((call) => call.arguments),
        [
          [
            "typescript",
            "7.0.2",
            specDirectory,
            {
              signal,
            },
          ],
        ],
      );
      assert.deepEqual(result, {
        module: "node_modules/typescript/package.json",
        version: "7.0.2",
      });
    });
    it("discovers the latest native compiler for managed upgrades", async () => {
      assert.equal(await server.latestServerVersion(api), "7.0.2");
      await server.installServer({ storagePath: specDirectory, api, signal });
      assert.deepEqual(
        api.npmInstallPackage.mock.calls.map((call) => call.arguments),
        [
          [
            "typescript",
            "7.0.2",
            specDirectory,
            {
              signal,
            },
          ],
        ],
      );
    });
    it("rejects a requested classic compiler before installation", async () => {
      await assert.rejects(
        server.installServer({ storagePath: specDirectory, version: "6.0.3", api, signal }),
        { message: /TypeScript 7/ },
      );
      assert.equal(api.npmInstallPackage.mock.callCount(), 0);
    });
    it("does not publish a cancelled or incomplete installation", async () => {
      const owner = new AbortController();
      api.npmInstallPackage.mock.mockImplementation(async () =>
        owner.abort(new Error("cancelled")),
      );
      await assert.rejects(
        server.installServer({
          storagePath: specDirectory,
          version: "7.0.2",
          api,
          signal: owner.signal,
        }),
        { message: "cancelled" },
      );
      assert.equal(api.npmPackageInstalledVersion.mock.callCount(), 0);
    });
    it("rejects an installation without a native compiler version", async () => {
      api.npmPackageInstalledVersion.mock.mockImplementation(() => null);
      await assert.rejects(
        server.installServer({ storagePath: specDirectory, version: "7.0.2", api, signal }),
        { message: /no native compiler/ },
      );
    });
  });
});
