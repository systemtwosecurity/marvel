import {
  emitEvent,
  emitPackChange,
  emitStop,
  type EmitDeps,
  type PackChangeInput,
  type StopInput,
} from './emit';

const STOP_FLAGS: Record<string, keyof StopInput> = {
  '--rule': 'rule',
  '--gate': 'gate',
  '--resolution': 'resolution',
  '--detail': 'detail',
  '--commit': 'commit',
};

const PACK_CHANGE_FLAGS: Record<string, keyof PackChangeInput> = {
  '--source': 'source',
  '--kind': 'kind',
  '--name': 'name',
  '--rule': 'rule',
};

function readFlags<Field extends string>(
  args: string[],
  flags: Record<string, Field>,
): Partial<Record<Field, string>> {
  const input: Partial<Record<Field, string>> = {};
  for (let index = 1; index + 1 < args.length; index += 2) {
    const field = flags[args[index]];
    if (field) input[field] = args[index + 1];
  }
  return input;
}

/**
 * Fails open: never throws, whatever the arguments are, and writes nothing to stdout.
 * A flag this parser does not know, or one with no value, is left out, so the contract check in
 * emitEvent reports what is missing in the local log.
 */
export function runEmit(args: string[], deps: EmitDeps = {}): void {
  try {
    switch (args[0]) {
      case 'stop':
        emitStop(readFlags(args, STOP_FLAGS), deps);
        return;
      case 'pack-change':
        emitPackChange(readFlags(args, PACK_CHANGE_FLAGS), deps);
        return;
      default:
        emitEvent({ event: args[0], properties: {} }, deps);
    }
  } catch {
    // emitEvent already records every failure it can; nothing here may reach the caller.
  }
}
