const STDIN_TIMEOUT_MS = 100;

/**
 * Read hook JSON from stdin, resolving on EOF, on error (with whatever arrived),
 * or STDIN_TIMEOUT_MS after the call, because Claude Code does not always pipe
 * stdin (SessionStart after /clear). Input arriving after that is not read.
 *
 * On resolve it detaches its data/end listeners and pauses stdin. A flowing
 * stdin with listeners keeps the event loop alive until EOF, so a subcommand
 * that returns without process.exit (review-context, query, tour) would
 * otherwise live as long as whoever holds the pipe. Pause rather than destroy:
 * setup-token hands the same stdin to readline afterwards. The error listener
 * stays so a stdin error after resolve is still swallowed rather than thrown.
 */
export function readStdin(input: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let resolved = false;

    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
    };

    const finish = () => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      input.removeListener('data', onData);
      input.removeListener('end', finish);
      input.pause();
      resolve(Buffer.concat(chunks).toString('utf-8'));
    };

    const timer = setTimeout(finish, STDIN_TIMEOUT_MS);

    input.on('data', onData);
    input.on('end', finish);
    input.on('error', finish);
  });
}
