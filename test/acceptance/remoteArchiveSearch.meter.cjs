// Opt-in Node preload. Keep samples off stdin/stdout and out of the MCP payload.
if (process.env.SFTP_SYNC_TEST_RSS === '1') {
  const sample = () => process.stderr.write('t51-rss=' + process.memoryUsage.rss() + '\n');
  sample();
  setInterval(sample, 5).unref();
}
