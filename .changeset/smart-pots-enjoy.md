---
'@solana/kit-plugin-wallet': patch
---

Fix the `react` peer dependency range so that the plugin can be installed in React 18 apps again. The range is now `>=18`, the same as `@solana/react`.
