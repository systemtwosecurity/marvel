import { serialTicker } from './serial-ticker';

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('serialTicker', () => {
  it('starts no second run while one is in flight, and runs again once it settles', async () => {
    const first = Promise.withResolvers<void>();
    const run = jest.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
    const tick = serialTicker(run, jest.fn());

    tick();
    tick();
    expect(run).toHaveBeenCalledTimes(1);

    first.resolve();
    await settle();
    tick();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('reports a run that rejects and keeps ticking', async () => {
    const failure = new Error('reap failed');
    const run = jest.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined);
    const onError = jest.fn();
    const tick = serialTicker(run, onError);

    tick();
    await settle();
    expect(onError).toHaveBeenCalledWith(failure);

    tick();
    await settle();
    expect(run).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
