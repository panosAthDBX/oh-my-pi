import {
	getWorkspaceLifecycleService,
	installWorkspaceLifecycleService,
	WorkspaceLifecycleService,
	type WorkspaceLifecycleServiceApi,
	type WorkspaceLease,
	type WorkspaceReleaseGate,
	type WorkspaceReleaseResult,
} from "../../task/workspace-lifecycle";
import { trackLateCleanup } from "../../utils/late-cleanup";
import { type RemoteObject, remoteClass, type RpcMethod, type RpcServe } from "../rpc";
import type { ThreadService, WorkerPeer } from "../services";
import { trackWorkerSubscription } from "./support";

const KIND = "workspace-lifecycle";
type LeaseInit = Omit<WorkspaceLease, "generation" | "ownerPid" | "state">;
type ReleaseOptions = { generation: string; reason: string };
type WorkspaceProtocol = {
	hostVersion: RpcMethod<[], string>;
	list: RpcMethod<[], WorkspaceLease[]>;
	hasLiveWorkspace: RpcMethod<[agentId: string], boolean>;
	hasGatedRelease: RpcMethod<[agentId: string], boolean>;
	inFlightGatedReleases: RpcMethod<[], Array<{ agentId: string; settled: () => Promise<void> }>>;
	whenSettled: RpcMethod<[agentId: string, generation: string], void>;
	holdAtShutdown: RpcMethod<[agentId: string, reason: string], void>;
	registerReleaseGate: RpcMethod<[gate: WorkspaceReleaseGate, key?: string], () => void>;
	release: RpcMethod<[agentId: string, opts: ReleaseOptions], WorkspaceReleaseResult>;
	register: RpcMethod<[init: LeaseInit, release: () => Promise<void>, ownerStartToken?: string], string>;
	update: RpcMethod<[agentId: string, generation: string, patch: Partial<WorkspaceLease>], void>;
	runFinished: RpcMethod<[agentId: string, generation: string], void>;
	runGates: RpcMethod<[agentId: string, generation: string], string | undefined>;
	runReleaseGates: RpcMethod<[lease: WorkspaceLease, reason: string], string | undefined>;
};

/** All lease mutations and plugin gates run on main, including nested worker spawns. */
class RemoteWorkspaceLifecycle
	extends remoteClass<WorkspaceProtocol>()({
		hostVersion: "get",
		list: "callSync",
		hasLiveWorkspace: "callSync",
		hasGatedRelease: "callSync",
		whenSettled: "call",
		holdAtShutdown: "call",
		registerReleaseGate: "callSync",
		release: "call",
		register: "callSync",
		update: "callSync",
		runFinished: "callSync",
		runGates: "call",
		runReleaseGates: "call",
	})
	implements WorkspaceLifecycleServiceApi
{
	readonly apiVersion = 1 as const;
	readonly #remote: RemoteObject<WorkspaceProtocol>;

	constructor(remote: RemoteObject<WorkspaceProtocol>) {
		super(remote);
		this.#remote = remote;
	}

	inFlightGatedReleases(): Array<{ agentId: string; settled: Promise<void> }> {
		return this.#remote.callSync("inFlightGatedReleases").map(entry => ({
			agentId: entry.agentId,
			settled: entry.settled(),
		}));
	}
}

interface OwnedLease {
	service: WorkspaceLifecycleService;
	agentId: string;
	generation: string;
	release: () => void;
}
interface WorkerOwnership {
	leases: Map<string, OwnedLease>;
	gates: Set<() => void>;
}
const owners = new Map<WorkerPeer["threadId"], WorkerOwnership>();

/** Persist `lease` as `held`, then drop its hold on its worker; a successor that reused its id is left alone. */
function holdOwnedLease(lease: OwnedLease, reason: string): Promise<void> {
	const current = lease.service.list().find(item => item.agentId === lease.agentId);
	if (current?.generation !== lease.generation) {
		lease.release();
		return Promise.resolve();
	}
	return lease.service.holdAtShutdown(lease.agentId, reason).finally(lease.release);
}

/**
 * Shutdown gave up on a worker that closed a session but never answered its dispose: persist every workspace lease
 * the worker still owns as `held` and drop that lease's hold on it, as the worker's exit would. The worker itself
 * keeps running, unheld.
 */
export async function holdWorkerLeases(threadId: WorkerPeer["threadId"], reason: string): Promise<void> {
	const owner = owners.get(threadId);
	if (!owner) return;
	const leases = [...owner.leases.values()];
	owner.leases.clear();
	await Promise.all(leases.map(lease => holdOwnedLease(lease, reason)));
}

export const workspaceLifecycleThreadService: ThreadService = {
	name: KIND,
	installMain(peer): void {
		const owner: WorkerOwnership = { leases: new Map(), gates: new Set() };
		owners.set(peer.threadId, owner);
		const serve: RpcServe<WorkspaceLifecycleService, WorkspaceProtocol> = {
			hostVersion: service => service.hostVersion,
			list: service => service.list(),
			hasLiveWorkspace: (service, id) => service.hasLiveWorkspace(id),
			hasGatedRelease: (service, id) => service.hasGatedRelease(id),
			inFlightGatedReleases: service =>
				service.inFlightGatedReleases().map(entry => ({
					agentId: entry.agentId,
					settled: () => entry.settled,
				})),
			whenSettled: (service, id, generation) => service.whenSettled(id, generation),
			holdAtShutdown: (service, id, reason) => service.holdAtShutdown(id, reason),
			registerReleaseGate: (service, gate, key) =>
				trackWorkerSubscription(owner.gates, service.registerReleaseGate(gate, key, peer.threadId)),
			release: (service, id, opts) => service.release(id, opts),
			register: (service, init, release, token) => {
				const generation = service.register(init, release, token);
				owner.leases.get(init.agentId)?.release();
				owner.leases.set(init.agentId, {
					service,
					agentId: init.agentId,
					generation,
					release: peer.retain?.() ?? (() => {}),
				});
				void service.whenSettled(init.agentId, generation).then(() => {
					const lease = owner.leases.get(init.agentId);
					if (lease?.generation !== generation) return;
					owner.leases.delete(init.agentId);
					lease.release();
				});
				return generation;
			},
			update: (service, id, generation, patch) => service.update(id, generation, patch),
			runFinished: (service, id, generation) => service.runFinished(id, generation),
			runGates: (service, id, generation) => service.runGates(id, generation),
			runReleaseGates: (service, lease, reason) => service.runReleaseGates(lease, reason),
		};
		peer.link.exportClass(
			KIND,
			(value): value is WorkspaceLifecycleService => value instanceof WorkspaceLifecycleService,
			serve,
		);
	},
	globals(): WorkspaceLifecycleServiceApi {
		return getWorkspaceLifecycleService();
	},
	onWorkerExit(peer, reason): void {
		const owner = owners.get(peer.threadId);
		owners.delete(peer.threadId);
		if (!owner) return;
		for (const stop of Array.from(owner.gates)) stop();
		for (const lease of owner.leases.values()) {
			// A delayed worker exit must not hold a successor that reused its id.
			trackLateCleanup(holdOwnedLease(lease, `workspace owner worker exited: ${reason}`), {
				agentId: lease.agentId,
				resource: "isolation",
			});
		}
		owner.leases.clear();
	},
	installWorker(link): void {
		link.importClass<RemoteWorkspaceLifecycle, WorkspaceProtocol>(
			KIND,
			remote => new RemoteWorkspaceLifecycle(remote),
		);
	},
	boot(globals): void {
		if (!(globals instanceof RemoteWorkspaceLifecycle))
			throw new Error("Malformed workspace lifecycle thread globals");
		installWorkspaceLifecycleService(globals);
	},
};
