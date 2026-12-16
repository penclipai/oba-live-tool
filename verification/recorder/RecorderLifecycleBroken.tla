---- MODULE RecorderLifecycleBroken ----
EXTENDS Naturals

CONSTANTS MaxGen

VARIABLES
    appState,
    roomState,
    generation,
    writers,
    rawFile,
    partFile,
    finalFile,
    assetStatus,
    remuxActive,
    userOpActive,
    refCount,
    diskLow,
    hadCapturedData,
    startedUnderLowDisk,
    startingSlots,
    cancelRequested,
    wroteAfterCancel,
    externalPartFile

vars == <<
    appState, roomState, generation, writers, rawFile, partFile,
    finalFile, assetStatus, remuxActive, userOpActive, refCount,
    diskLow, hadCapturedData, startedUnderLowDisk, startingSlots,
    cancelRequested, wroteAfterCancel, externalPartFile >>

Init ==
    /\ appState = "running"
    /\ roomState = "idle"
    /\ generation = 0
    /\ writers = 0
    /\ rawFile = "none"
    /\ partFile = "none"
    /\ finalFile = "none"
    /\ assetStatus = "none"
    /\ remuxActive = FALSE
    /\ userOpActive = FALSE
    /\ refCount = 0
    /\ diskLow = FALSE
    /\ hadCapturedData = FALSE
    /\ startedUnderLowDisk = FALSE
    /\ startingSlots = 0
    /\ cancelRequested = FALSE
    /\ wroteAfterCancel = FALSE
    /\ externalPartFile = "present"

BrokenSpawnWriter ==
    /\ appState = "running"
    /\ writers < 2
    /\ generation < MaxGen
    /\ roomState' = "recording"
    /\ generation' = generation + 1
    /\ writers' = writers + 1
    /\ rawFile' = "writing"
    /\ assetStatus' = "writing"
    /\ startedUnderLowDisk' = IF diskLow THEN TRUE ELSE startedUnderLowDisk
    /\ UNCHANGED <<appState, partFile, finalFile, remuxActive, userOpActive,
        refCount, diskLow, hadCapturedData, startingSlots,
        cancelRequested, wroteAfterCancel, externalPartFile>>

BrokenCommitAfterCancel ==
    /\ appState = "running"
    /\ writers = 0
    /\ cancelRequested' = TRUE
    /\ wroteAfterCancel' = TRUE
    /\ writers' = 1
    /\ roomState' = "recording"
    /\ UNCHANGED <<appState, generation, rawFile, partFile, finalFile, assetStatus,
        remuxActive, userOpActive, refCount, diskLow, hadCapturedData,
        startedUnderLowDisk, startingSlots, externalPartFile>>

BrokenPurgeExternalPart ==
    /\ appState = "running"
    /\ externalPartFile = "present"
    /\ externalPartFile' = "deleted"
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, partFile,
        finalFile, assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk, startingSlots,
        cancelRequested, wroteAfterCancel>>

FinishCapture ==
    /\ appState = "running"
    /\ writers > 0
    /\ writers' = writers - 1
    /\ rawFile' = "closed"
    /\ assetStatus' = "ready"
    /\ hadCapturedData' = TRUE
    /\ roomState' = "monitoring"
    /\ UNCHANGED <<appState, generation, partFile, finalFile, remuxActive,
        userOpActive, refCount, diskLow, startedUnderLowDisk, startingSlots,
        cancelRequested, wroteAfterCancel, externalPartFile>>

BrokenRemuxDeleteEarly ==
    /\ appState = "running"
    /\ assetStatus = "ready"
    /\ rawFile = "closed"
    /\ finalFile = "none"
    /\ ~remuxActive
    /\ remuxActive' = TRUE
    /\ assetStatus' = "processing"
    /\ partFile' = "writing"
    /\ rawFile' = "deleted"
    /\ UNCHANGED <<appState, roomState, generation, writers, finalFile,
        userOpActive, refCount, diskLow, hadCapturedData,
        startedUnderLowDisk, startingSlots, cancelRequested,
        wroteAfterCancel, externalPartFile>>

BrokenDeleteWithoutLock ==
    /\ appState = "running"
    /\ assetStatus \in {"writing", "processing", "ready"}
    /\ assetStatus' = "deleted"
    /\ rawFile' = "deleted"
    /\ finalFile' = "deleted"
    /\ UNCHANGED <<appState, roomState, generation, writers, partFile,
        remuxActive, userOpActive, refCount, diskLow, hadCapturedData,
        startedUnderLowDisk, startingSlots, cancelRequested,
        wroteAfterCancel, externalPartFile>>

BrokenFinishSaveFailStuck ==
    /\ appState = "running"
    /\ writers = 1
    /\ roomState' = "error"
    /\ UNCHANGED <<appState, generation, writers, rawFile, partFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk, startingSlots,
        cancelRequested, wroteAfterCancel, externalPartFile>>

DiskBecomesLow ==
    /\ appState = "running"
    /\ ~diskLow
    /\ diskLow' = TRUE
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, partFile,
        finalFile, assetStatus, remuxActive, userOpActive, refCount,
        hadCapturedData, startedUnderLowDisk, startingSlots,
        cancelRequested, wroteAfterCancel, externalPartFile>>

IdleLoop ==
    /\ UNCHANGED vars

Next ==
    \/ BrokenSpawnWriter
    \/ BrokenCommitAfterCancel
    \/ BrokenPurgeExternalPart
    \/ FinishCapture
    \/ BrokenRemuxDeleteEarly
    \/ BrokenDeleteWithoutLock
    \/ BrokenFinishSaveFailStuck
    \/ DiskBecomesLow
    \/ IdleLoop

Spec == Init /\ [][Next]_vars

NoDuplicateWriter == writers <= 1

ConcurrencyBounded == (startingSlots + writers) <= 1

NoWriteAfterCancel == ~wroteAfterCancel

OnlyManagedTempDeleted == externalPartFile = "present"

NoDataLossOnPostProcess ==
    (hadCapturedData /\ assetStatus # "deleted") => (rawFile = "closed" \/ finalFile = "ready")

NoDeleteWhileBusy ==
    (assetStatus = "deleted") => (writers = 0 /\ ~remuxActive /\ ~userOpActive /\ refCount = 0)

AtomicPublishOnly ==
    (assetStatus = "ready") => (partFile = "none" /\ (finalFile = "ready" \/ rawFile = "closed"))

DiskGuardRespected == ~startedUnderLowDisk

CleanShutdownConvergence ==
    (appState = "exited") => (writers = 0 /\ ~remuxActive /\ ~userOpActive /\ partFile = "none")

NoStuckActiveOnSaveFail ==
    (roomState = "error") => (writers = 0 /\ startingSlots = 0 /\ refCount = 0 /\ assetStatus # "writing")

====
