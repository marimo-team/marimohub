import { ProjectId, NotebookId, JobId, RunId, VersionId } from '../../ids';
import { jobLiveRunner } from './liveRunner';

export const identity = {
	project_id: ProjectId.create(),
	notebook_id: NotebookId.create(),
	job_id: JobId.create(),
	run_id: RunId.create(),
	attempt: 2,
	source_version_id: VersionId.create(),
};
export const liveRunner = jobLiveRunner(identity);

export const runnerFixture = `__name__ = "fixture"\n${liveRunner}`;
