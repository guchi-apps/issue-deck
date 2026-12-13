import { db } from "@/lib/db";

/**
 * 使用量の行を、ownerを含むリポジトリ名へ結び付けて利用者の閲覧範囲を決める。
 *
 * `SessionUsage.repository`はownerを除いた短い名前しか持たない。Actionsの行は実行URLから
 * ownerが分かるが、ローカルの行は同じ短い名前の登録が1つだけのときに限り特定できる。
 */

type UsageRepositoryRow = { repository: string | null; runUrl?: string | null };

const RUN_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/actions\//;

export async function loadUsageRepositoryScope(
  userId: string,
  resolveRepositoryName: ((name: string) => string) | null = null,
) {
  const [registered, permitted] = await Promise.all([
    db.repository.findMany({
      select: {
        id: true,
        name: true,
        fullName: true,
        ownerLogin: true,
        installation: { select: { installationId: true } },
      },
    }),
    db.repository.findMany({
      where: { installation: { userInstallations: { some: { userId } } } },
      select: { fullName: true },
    }),
  ]);
  const accessible = new Set(permitted.map((repository) => repository.fullName));

  const fullNamesByName = new Map<string, Set<string>>();
  for (const repository of registered) {
    const fullNames = fullNamesByName.get(repository.name) ?? new Set<string>();
    fullNames.add(repository.fullName);
    fullNamesByName.set(repository.name, fullNames);
  }

  /** 行のリポジトリをownerまで特定する。特定できなければnull */
  function identify(row: UsageRepositoryRow): string | null {
    if (!row.repository) return null;
    const run = row.runUrl ? RUN_URL.exec(row.runUrl) : null;
    if (run) {
      return `${run[1]}/${resolveRepositoryName ? resolveRepositoryName(run[2]) : run[2]}`;
    }
    const fullNames = fullNamesByName.get(row.repository);
    return fullNames?.size === 1 ? [...fullNames][0] : null;
  }

  return {
    accessible,
    identify,
    /**
     * 利用者に見せてよい行か。ownerを特定できない行は、同じ名前の登録すべてに
     * アクセスできる場合だけ見せる。登録の無い名前は見せない。
     */
    canView(row: UsageRepositoryRow): boolean {
      if (!row.repository) return true;
      const fullName = identify(row);
      if (fullName) return accessible.has(fullName);
      const candidates = [...(fullNamesByName.get(row.repository) ?? [])];
      return candidates.length > 0 && candidates.every((candidate) => accessible.has(candidate));
    },
    /** 短い名前から、アクセスできる唯一のリポジトリを引く（題名の解決用） */
    repositoryByName: new Map(
      registered
        .filter(
          (repository) =>
            fullNamesByName.get(repository.name)?.size === 1 && accessible.has(repository.fullName),
        )
        .map((repository) => [repository.name, repository]),
    ),
  };
}

export type UsageRepositoryScope = Awaited<ReturnType<typeof loadUsageRepositoryScope>>;
