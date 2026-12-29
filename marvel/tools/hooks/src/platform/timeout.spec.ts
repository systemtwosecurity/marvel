/**
 * Timeout Command Detection Tests
 */

import { spawnSync } from "child_process";
import { checkTimeoutCommand } from "./timeout";

jest.mock("child_process", () => ({
  spawnSync: jest.fn(),
}));

const mockedSpawnSync = spawnSync as jest.MockedFunction<typeof spawnSync>;

describe("checkTimeoutCommand", () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    jest.resetAllMocks();
    Object.defineProperty(process, "platform", { value: originalPlatform });
  });

  it("should return available: true on non-darwin platforms", () => {
    Object.defineProperty(process, "platform", { value: "linux" });

    const result = checkTimeoutCommand();

    expect(result.available).toBe(true);
    expect(mockedSpawnSync).not.toHaveBeenCalled();
  });

  it("should return available: true when timeout exists on macOS", () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    mockedSpawnSync.mockReturnValueOnce({
      status: 0,
      stdout: Buffer.from("/usr/local/bin/timeout"),
      stderr: Buffer.from(""),
      pid: 1,
      output: [],
      signal: null,
    });

    const result = checkTimeoutCommand();

    expect(result.available).toBe(true);
    expect(mockedSpawnSync).toHaveBeenCalledWith("which", ["timeout"], {
      stdio: "pipe",
      timeout: 2000,
    });
  });

  it("should return available: true when gtimeout exists on macOS", () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    // timeout not found
    mockedSpawnSync.mockReturnValueOnce({
      status: 1,
      stdout: Buffer.from(""),
      stderr: Buffer.from(""),
      pid: 1,
      output: [],
      signal: null,
    });
    // gtimeout found
    mockedSpawnSync.mockReturnValueOnce({
      status: 0,
      stdout: Buffer.from("/usr/local/bin/gtimeout"),
      stderr: Buffer.from(""),
      pid: 1,
      output: [],
      signal: null,
    });

    const result = checkTimeoutCommand();

    expect(result.available).toBe(true);
    expect(mockedSpawnSync).toHaveBeenCalledTimes(2);
    expect(mockedSpawnSync).toHaveBeenCalledWith("which", ["gtimeout"], {
      stdio: "pipe",
      timeout: 2000,
    });
  });

  it("should return available: false when neither exists on macOS", () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    mockedSpawnSync.mockReturnValue({
      status: 1,
      stdout: Buffer.from(""),
      stderr: Buffer.from(""),
      pid: 1,
      output: [],
      signal: null,
    });

    const result = checkTimeoutCommand();

    expect(result.available).toBe(false);
    expect(mockedSpawnSync).toHaveBeenCalledTimes(2);
  });
});
