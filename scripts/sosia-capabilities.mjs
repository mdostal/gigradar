// Static protocol probe: never opens config, a database or a Sosia home.
if (process.argv.length !== 2) {
  console.error("Usage: npm run --silent sosia:capabilities");
  process.exitCode = 2;
} else {
  console.log(JSON.stringify({ keepsCollecting: true, version: 1 }));
}
