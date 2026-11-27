package com.jws.collector;

import android.app.job.*;
import android.content.ComponentName;
import android.content.Context;
import java.util.concurrent.atomic.AtomicBoolean;

/** Opportunistic network delivery; Android controls when this job gets CPU time. */
public final class SyncJobService extends JobService {
    private static final int JOB_ID = 7788;
    private AtomicBoolean stopped;

    public static void schedule(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        JobInfo existing = scheduler.getPendingJob(JOB_ID);
        if (existing == null || !existing.isPersisted()) {
            scheduler.schedule(new JobInfo.Builder(JOB_ID, new ComponentName(context, SyncJobService.class))
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setMinimumLatency(1000).setPersisted(true)
                    .setBackoffCriteria(30000, JobInfo.BACKOFF_POLICY_EXPONENTIAL).build());
        }
    }

    @Override public boolean onStartJob(JobParameters parameters) {
        AtomicBoolean cancelled = new AtomicBoolean(false);
        stopped = cancelled;
        try {
            Collector collector = Collector.get(this);
            collector.requestSync(false, success -> {
                if (!cancelled.get()) jobFinished(parameters,
                        collector.settings.ready() && (!success || collector.pending > collector.blocked));
            });
            return true;
        } catch (Exception error) { return false; }
    }

    @Override public boolean onStopJob(JobParameters parameters) {
        if (stopped != null) stopped.set(true);
        return true;
    }
}
