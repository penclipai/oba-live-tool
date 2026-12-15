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
    startedUnderLowDisk

vars == <<
    appState, roomState, generation, writers, rawFile, partFile,
    finalFile, assetStatus, remuxActive, userOpActive, refCount,
    diskLow, hadCapturedData, startedUnderLowDisk >>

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
        refCount, diskLow, hadCapturedData>>

FinishCapture ==
    /\ appState = "running"
    /\ writers > 0
    /\ writers' = writers - 1
    /\ rawFile' = "closed"
    /\ assetStatus' = "ready"
    /\ hadCapturedData' = TRUE
    /\ roomState' = "monitoring"
    /\ UNCHANGED <<appState, generation, partFile, finalFile, remuxActive,
        userOpActive, refCount, diskLow, startedUnderLowDisk>>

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
        startedUnderLowDisk>>

BrokenDeleteWithoutLock ==
    /\ appState = "running"
    /\ assetStatus \in {"writing", "processing", "ready"}
    /\ assetStatus' = "deleted"
    /\ rawFile' = "deleted"
    /\ finalFile' = "deleted"
    /\ UNCHANGED <<appState, roomState, generation, writers, partFile,
        remuxActive, userOpActive, refCount, diskLow, hadCapturedData,
        startedUnderLowDisk>>

DiskBecomesLow ==
    /\ appState = "running"
    /\ ~diskLow
    /\ diskLow' = TRUE
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, partFile,
        finalFile, assetStatus, remuxActive, userOpActive, refCount,
        hadCapturedData, startedUnderLowDisk>>

IdleLoop ==
    /\ UNCHANGED vars

Next ==
    \/ BrokenSpawnWriter
    \/ FinishCapture
    \/ BrokenRemuxDeleteEarly
    \/ BrokenDeleteWithoutLock
    \/ DiskBecomesLow
    \/ IdleLoop

Spec == Init /\ [][Next]_vars

NoDuplicateWriter == writers <= 1

NoDataLossOnPostProcess ==
    (hadCapturedData /\ assetStatus # "deleted") => (rawFile = "closed" \/ finalFile = "ready")

NoDeleteWhileBusy ==
    (assetStatus = "deleted") => (writers = 0 /\ ~remuxActive /\ ~userOpActive /\ refCount = 0)

AtomicPublishOnly ==
    (assetStatus = "ready") => (partFile = "none" /\ (finalFile = "ready" \/ rawFile = "closed"))

DiskGuardRespected == ~startedUnderLowDisk

CleanShutdownConvergence ==
    (appState = "exited") => (writers = 0 /\ ~remuxActive /\ ~userOpActive /\ partFile = "none")

====
