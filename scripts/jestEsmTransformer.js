// Transpiles ESM-only dependencies to CommonJS for Jest, which can't require() ESM before Node 24.9.
// Not done with ts-jest: it would reuse the project's ES6 target, which breaks BigInt exponentiation.
const ts = require('typescript');

module.exports = {
  process(sourceText, sourcePath) {
    return {
      code: ts.transpileModule(sourceText, {
        fileName: sourcePath,
        compilerOptions: {
          allowJs: true,
          esModuleInterop: true,
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022
        }
      }).outputText
    };
  }
};
