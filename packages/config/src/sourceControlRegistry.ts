import type { PublicationActor } from '@marimo-hub/core/source-control-publication';
import type {
	RepositoryReader,
	SourceControlPublisher,
	SourceControlReader,
	SourceControlRegistry,
	WorkingBranchWriter,
} from '@marimo-hub/core/ports/source-control';
import type { ProjectId, UserId } from '@marimo-hub/core/ids';
import type { GitProvider, GitProviderHosts } from '@marimo-hub/core/git-repo';
import { ConfigError } from './errors';

const WORKING_BRANCH_ENABLED_ENV = 'MARIMOHUB_SOURCE_CONTROL_WORKING_BRANCH_ENABLED';

export type AuthorizeRepository = (repository: string, projectId?: ProjectId) => void;
type RepositoryArgument = string | { repository: string };

export interface SourceControlRegistration {
	reader?: SourceControlReader;
	publisher?: SourceControlPublisher;
	personalPublisher?: (
		actor: Extract<PublicationActor, { kind: 'user' }>,
	) => SourceControlPublisher & { repositoryReader?: RepositoryReader };
	publicationActor?: (userId: UserId) => Promise<PublicationActor>;
	authorize?: AuthorizeRepository;
	repositoryHosts?: SourceControlRegistry['repositoryHosts'];
}

export class ConfiguredSourceControlRegistry implements SourceControlRegistry {
	private readonly publishers = new Map<
		string,
		SourceControlRegistration & { publisher: SourceControlPublisher }
	>();
	private readonly readers = new Map<
		string,
		SourceControlRegistration & { reader: SourceControlReader }
	>();
	readonly repositoryHosts: GitProviderHosts;
	readonly workingBranchesEnabled: boolean;
	private readonly workingBranchProviderIds: readonly string[];

	constructor(
		registrations: readonly SourceControlRegistration[],
		options: { workingBranchesEnabled?: boolean } = {},
	) {
		const hosts: Record<string, GitProvider> = {};
		Object.setPrototypeOf(hosts, null);
		for (const registration of registrations) {
			const { reader, publisher } = registration;
			if (reader) {
				if (this.readers.has(reader.provider))
					throw new ConfigError('Source-control provider ids must be unique');
				this.readers.set(reader.provider, { ...registration, reader });
			}
			if (publisher) {
				if (this.publishers.has(publisher.provider))
					throw new ConfigError('Source-control provider ids must be unique');
				this.publishers.set(publisher.provider, { ...registration, publisher });
			}
			for (const [host, provider] of Object.entries(registration.repositoryHosts ?? {})) {
				if (Object.hasOwn(hosts, host) && hosts[host] !== provider)
					throw new ConfigError(`Source-control host ${host} has conflicting providers`);
				hosts[host] = provider;
			}
		}
		this.repositoryHosts = hosts;
		this.workingBranchProviderIds = [...this.publishers.values()]
			.filter(
				({ publisher }) =>
					publisher.workingBranches &&
					this.readers.get(publisher.provider)?.reader.fetchGitDirectory,
			)
			.map(({ publisher }) => publisher.provider);
		this.workingBranchesEnabled = options.workingBranchesEnabled ?? false;
		if (!this.workingBranchesEnabled) return;
		if (this.workingBranchProviderIds.length === 0)
			throw new ConfigError(
				`${WORKING_BRANCH_ENABLED_ENV} requires a provider that supports working branches. Configure the GitHub App (MARIMOHUB_SOURCE_CONTROL_GITHUB_APP_ID and MARIMOHUB_SOURCE_CONTROL_GITHUB_APP_PRIVATE_KEY) or unset it.`,
				{ variable: WORKING_BRANCH_ENABLED_ENV },
			);
		for (const provider of this.workingBranchProviderIds) {
			if (this.publishers.get(provider)?.authorize) continue;
			const policy = `MARIMOHUB_SOURCE_CONTROL_${provider.toUpperCase().replaceAll('-', '_')}_ALLOWED_REPOSITORIES`;
			console.warn(
				`${WORKING_BRANCH_ENABLED_ENV} is on without ${policy}; every project editor can create branches, commit, and open PRs through the server identity in every ${provider} repository it can write (for GitHub, every repository the App is installed on). Set ${policy} to restrict this.`,
			);
		}
	}

	assertRepositoryAllowed(provider: string, repository: string, projectId: ProjectId): void {
		const policies = new Set([
			this.readers.get(provider)?.authorize,
			this.publishers.get(provider)?.authorize,
		]);
		for (const authorize of policies) authorize?.(repository, projectId);
	}

	getReader(provider: string, projectId?: ProjectId): SourceControlReader | undefined {
		const registration = this.readers.get(provider);
		if (!registration) return undefined;
		const { reader, authorize } = registration;
		if (!authorize) return reader;
		const fetchGitDirectory = reader.fetchGitDirectory?.bind(reader);
		return {
			provider,
			previews: reader.previews,
			...(reader.listBranches
				? { listBranches: this.guard(reader.listBranches.bind(reader), authorize, projectId) }
				: {}),
			...(reader.listCommits
				? { listCommits: this.guard(reader.listCommits.bind(reader), authorize, projectId) }
				: {}),
			...(reader.resolveCommit
				? { resolveCommit: this.guard(reader.resolveCommit.bind(reader), authorize, projectId) }
				: {}),
			...(reader.getPullRequest
				? { getPullRequest: this.guard(reader.getPullRequest.bind(reader), authorize, projectId) }
				: {}),
			supportsRepository: (repository) => {
				if (!reader.supportsRepository(repository)) return false;
				authorize(repository, projectId);
				return true;
			},
			getBranchHead: this.guard(reader.getBranchHead.bind(reader), authorize, projectId),
			fetchWorkspace: this.guard(reader.fetchWorkspace.bind(reader), authorize, projectId),
			...(fetchGitDirectory
				? { fetchGitDirectory: this.guard(fetchGitDirectory, authorize, projectId) }
				: {}),
		};
	}

	async publicationActor(provider: string, userId: UserId): Promise<PublicationActor> {
		return (
			this.publishers.get(provider)?.publicationActor?.(userId) ?? {
				kind: 'app',
				verification: 'unchecked',
			}
		);
	}

	async getUserRepositoryReader(provider: string, projectId: ProjectId, userId: UserId) {
		const registration = this.publishers.get(provider);
		if (!registration?.personalPublisher) return;
		const actor = await this.publicationActor(provider, userId);
		if (actor.kind !== 'user' || actor.userId !== userId) return;
		const reader = registration.personalPublisher(actor).repositoryReader;
		if (!reader) return;
		const authorize = (repository: string) =>
			this.assertRepositoryAllowed(provider, repository, projectId);
		return {
			browse: this.guard(reader.browse.bind(reader), authorize, projectId),
			readFile: this.guard(reader.readFile.bind(reader), authorize, projectId),
		};
	}

	getPublisher(
		provider: string,
		projectId?: ProjectId,
		actor?: PublicationActor,
	): SourceControlPublisher | undefined {
		const registration = this.publishers.get(provider);
		if (!registration) return undefined;
		if (actor?.kind === 'app' && actor.verification !== 'unchecked')
			throw new ConfigError('Verified App publication is not supported');
		const { authorize } = registration;
		const publisher =
			actor?.kind === 'user' ? registration.personalPublisher?.(actor) : registration.publisher;
		if (!publisher) throw new ConfigError('The publication account is not configured');
		const workingBranches =
			this.workingBranchesEnabled && this.readers.get(provider)?.reader.fetchGitDirectory
				? publisher.workingBranches
				: undefined;
		if (!authorize && workingBranches === publisher.workingBranches) return publisher;
		const check = authorize ?? (() => {});
		const updateChangeRequest = publisher.updateChangeRequest?.bind(publisher);
		return {
			provider,
			...(publisher.cleanupPreparation
				? {
						cleanupPreparation: this.guard(
							publisher.cleanupPreparation.bind(publisher),
							check,
							projectId,
						),
					}
				: {}),
			openChangeRequest: this.guard(publisher.openChangeRequest.bind(publisher), check, projectId),
			...(updateChangeRequest
				? { updateChangeRequest: this.guard(updateChangeRequest, check, projectId) }
				: {}),
			...(workingBranches
				? { workingBranches: this.guardWorkingBranches(workingBranches, check, projectId) }
				: {}),
		};
	}

	private guardWorkingBranches(
		writer: WorkingBranchWriter,
		authorize: AuthorizeRepository,
		projectId?: ProjectId,
	): WorkingBranchWriter {
		return {
			...(writer.browse
				? { browse: this.guard(writer.browse.bind(writer), authorize, projectId) }
				: {}),
			createBranch: this.guard(writer.createBranch.bind(writer), authorize, projectId),
			prepareCommit: this.guard(writer.prepareCommit.bind(writer), authorize, projectId),
			advanceBranch: this.guard(writer.advanceBranch.bind(writer), authorize, projectId),
			openBranchChangeRequest: this.guard(
				writer.openBranchChangeRequest.bind(writer),
				authorize,
				projectId,
			),
			inspectBranch: this.guard(writer.inspectBranch.bind(writer), authorize, projectId),
		};
	}

	workingBranchProviders(): readonly string[] {
		return this.workingBranchesEnabled ? this.workingBranchProviderIds : [];
	}

	publisherProviders(): readonly string[] {
		return [...this.publishers.keys()];
	}

	readerProviders(): readonly string[] {
		return [...this.readers.keys()];
	}

	pullSourceProviders(): readonly string[] {
		return [...this.readers.values()]
			.filter(({ reader }) => reader.fetchGitDirectory)
			.map(({ reader }) => reader.provider);
	}

	private guard<Args extends [RepositoryArgument, ...unknown[]], Result>(
		operation: (...args: Args) => Promise<Result>,
		authorize: AuthorizeRepository,
		projectId?: ProjectId,
	): (...args: Args) => Promise<Result> {
		return async (...args) => {
			const first = args[0];
			authorize(typeof first === 'string' ? first : first.repository, projectId);
			return operation(...args);
		};
	}
}
