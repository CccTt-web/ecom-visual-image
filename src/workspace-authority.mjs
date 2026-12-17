import fs from 'node:fs';
import path from 'node:path';

const fail = (code, message) => {
  throw Object.assign(new Error(message), { code });
};

export const within = (root, target) => target === root || target.startsWith(root + path.sep);

/**
 * Safely resolves a relative path inside `root`, rejecting path traversal,
 * hidden path segments, control/illegal characters, and symlinks anywhere along the path.
 */
export function safeReferencePath(root, relative) {
  if (
    typeof relative !== 'string' ||
    !relative ||
    relative.length > 1500 ||
    path.isAbsolute(relative) ||
    relative.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(relative) ||
    relative.split('/').some((p) => !p || p.startsWith('.') || /[:*?"<>|]/.test(p))
  ) {
    fail(
      'INVALID_REFERENCES',
      '参考图必须是当前授权范围内的相对路径，不接受 URL、资产 URI、隐藏路径或跨目录引用。',
    );
  }
  if (fs.lstatSync(root).isSymbolicLink()) {
    fail('UNSAFE_REFERENCE_PATH', '参考图根目录不能是符号链接。');
  }
  const canonical = fs.realpathSync(root);
  let target = canonical;
  for (const part of relative.split('/')) {
    target = path.join(target, part);
    if (fs.lstatSync(target).isSymbolicLink()) {
      fail('UNSAFE_REFERENCE_PATH', '参考图路径不能包含符号链接。');
    }
  }
  return target;
}

/**
 * Resolves and validates an output root directory before creating subdirectories,
 * preventing symlink escapes outside the host's workspace-only filesystem policy.
 */
export function resolveOutputRoot(ctx, config, create = false) {
  if (!ctx.workspaceDir || !path.isAbsolute(ctx.workspaceDir)) {
    fail('MISSING_WORKSPACE', '缺少宿主提供的 workspaceDir。');
  }
  const ws = fs.realpathSync(ctx.workspaceDir);
  const requested = config?.outputRoot || ws;
  if (!path.isAbsolute(requested)) {
    fail('INVALID_OUTPUT_ROOT', 'outputRoot 必须是绝对路径。');
  }
  const resolved = path.resolve(requested);
  const policy = ctx.fsPolicy;

  let ancestor = resolved;
  const missing = [];
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) fail('INVALID_OUTPUT_ROOT', '无法解析输出根目录。');
    missing.unshift(path.basename(ancestor));
    ancestor = parent;
  }

  const canonicalDestination = path.join(fs.realpathSync(ancestor), ...missing);
  if (policy?.workspaceOnly) {
    const allowedRoot = fs.realpathSync(policy.root || ws);
    if (!within(allowedRoot, resolved) || !within(allowedRoot, canonicalDestination)) {
      fail('OUTPUT_OUTSIDE_POLICY', 'outputRoot 超出宿主 workspace-only 文件权限。');
    }
  }

  if (create) {
    fs.mkdirSync(canonicalDestination, { recursive: true, mode: 0o700 });
  }
  if (!fs.existsSync(canonicalDestination)) return null;

  const finalRoot = fs.realpathSync(canonicalDestination);
  if (policy?.workspaceOnly && !within(fs.realpathSync(policy.root || ws), finalRoot)) {
    fail('OUTPUT_OUTSIDE_POLICY', 'outputRoot 超出宿主文件权限。');
  }
  return finalRoot;
}

/**
 * Creates a reference & publication authority for the current invocation.
 *
 * Hosts that require custom multi-tenant scoping may inject `ctx.referenceAuthority`;
 * otherwise this defaults to strict workspace scoping with symlink and policy checks.
 */
export function createWorkspaceAuthority(api, ctx, cfg, signal) {
  if (ctx?.referenceAuthority && typeof ctx.referenceAuthority.assertCurrent === 'function') {
    return ctx.referenceAuthority;
  }
  if (!ctx?.workspaceDir || !path.isAbsolute(ctx.workspaceDir)) {
    fail('MISSING_WORKSPACE', '缺少宿主提供的 workspaceDir。');
  }

  const root = fs.realpathSync(ctx.workspaceDir);
  const publishRoot = resolveOutputRoot(ctx, api?.pluginConfig || {}, false) || root;

  const assertCurrent = () => {
    if (typeof ctx.assertInvocationCurrent === 'function') {
      ctx.assertInvocationCurrent();
    }
    signal?.throwIfAborted();
  };

  return {
    kind: 'workspace',
    root,
    publishRoot,
    workspaceId: ctx.workspaceId || null,
    assertCurrent,
    publicationSnapshot() {
      assertCurrent();
      return {
        root: resolveOutputRoot(ctx, api?.pluginConfig || {}, false) || root,
        agentId: ctx.agentId,
        sessionId: ctx.sessionId,
        sessionKey: ctx.sessionKey,
        workspaceId: ctx.workspaceId || null,
      };
    },
    authorize(relative) {
      assertCurrent();
      const target = safeReferencePath(root, relative);
      if (ctx.fsPolicy?.workspaceOnly && !within(fs.realpathSync(ctx.fsPolicy.root || root), target)) {
        fail('REFERENCE_OUTSIDE_POLICY', '参考图超出宿主文件权限。');
      }
    },
    verify() {
      assertCurrent();
    },
  };
}
