import { packageConfig } from '../../eslint.config.mjs';

export default packageConfig({
  // Vendored byte for byte from its own repositories (vendor/*/COMMIT): never reformatted or linted here.
  ignores: ['src/vendor/**'],
});
