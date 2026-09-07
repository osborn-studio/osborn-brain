import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

export interface HealthOptions {
  production?: boolean;
  runtimeDir?: string;
  sourceDir?: string;
}

export type PathState =
  | "unconfigured"
  | "invalid_path"
  | "missing"
  | "not_directory"
  | "inaccessible"
  | "error"
  | "available";

export interface PathCheck {
  state: PathState;
  path: string | null;
  resolved_path: string | null;
  checked_at: string;
  evidence: string;
  message: string;
}

async function checkDirectory(
  path: string | undefined,
  setting: string,
  checkedAt: string,
): Promise<PathCheck> {
  const result: PathCheck = {
    state: "unconfigured",
    path: path || null,
    resolved_path: null,
    checked_at: checkedAt,
    evidence: `配置项 ${setting}；未执行文件系统检查`,
    message: `尚未配置：请通过 ${setting} 指定绝对目录路径后重启控制台。`,
  };
  if (!path) return result;
  if (!isAbsolute(path) || path.includes("\0")) {
    return {
      ...result,
      state: "invalid_path",
      message: "路径无效：请设置不含空字符的绝对目录路径。",
    };
  }
  result.evidence = `配置项 ${setting}；本机 stat / realpath / access（只读元数据检查）`;
  try {
    if (!(await stat(path)).isDirectory()) {
      return { ...result, state: "not_directory", message: "该路径不是目录，请检查目录配置。" };
    }
    result.resolved_path = await realpath(path);
    await access(path, constants.R_OK | constants.X_OK);
    return {
      ...result,
      state: "available",
      message: "目录存在且可读取/进入；未扫描内容，未验证写权限或数据库。",
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        ...result,
        state: "missing",
        message: "目录不存在或源卷未挂载；请核对路径和挂载状态。控制台不会自动创建目录。",
      };
    }
    if (code === "EACCES" || code === "EPERM") {
      return {
        ...result,
        state: "inaccessible",
        message: "无法访问目录，请检查当前用户的读取与目录访问权限。",
      };
    }
    return { ...result, state: "error", message: "目录检查失败，请核对路径、符号链接及磁盘状态。" };
  }
}

export async function collectHealth(options: HealthOptions) {
  const checkedAt = new Date().toISOString();
  const [runtime, source] = await Promise.all([
    checkDirectory(options.runtimeDir, "OSBORN_CONSOLE_RUNTIME_DIR", checkedAt),
    checkDirectory(options.sourceDir, "OSBORN_CONSOLE_SOURCE_DIR", checkedAt),
  ]);
  if (options.production) {
    for (const check of [runtime, source]) {
      check.path = null;
      check.resolved_path = null;
    }
  }
  return {
    mode: "首版开发中" as const,
    slice: options.production ? ("T07a1" as const) : ("T01" as const),
    read_only: !options.production,
    checked_at: checkedAt,
    runtime,
    source,
    provider: {
      state: "not_checked" as const,
      checked_at: checkedAt,
      evidence: options.production
        ? "启动时已验证依赖；GET 不探测登录或调用模型"
        : "T01 不执行 Provider 探测；此时间仅为状态报告生成时间",
      message: "未检查：未调用 Provider，登录、模型及额度状态未知。",
    },
  };
}

export type ConsoleHealth = Awaited<ReturnType<typeof collectHealth>>;
