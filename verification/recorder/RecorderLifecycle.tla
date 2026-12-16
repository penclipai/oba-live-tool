---- MODULE RecorderLifecycle ----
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
    probingSlots,
    startingSlots,
    cancelRequested,
    wroteAfterCancel,
    externalPartFile

vars == <<
    appState, roomState, generation, writers, rawFile, partFile,
    finalFile, assetStatus, remuxActive, userOpActive, refCount,
    diskLow, hadCapturedData, startedUnderLowDisk, probingSlots, startingSlots,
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
    /\ probingSlots = 0
    /\ startingSlots = 0
    /\ cancelRequested = FALSE
    /\ wroteAfterCancel = FALSE
    /\ externalPartFile = "present"

StartMonitoring ==
    /\ appState = "running"
    /\ roomState \in {"idle", "error"}
    /\ writers = 0
    /\ startingSlots = 0
    /\ roomState' = "monitoring"
    /\ UNCHANGED <<appState, generation, writers, rawFile, partFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk, probingSlots, startingSlots,
        cancelRequested, wroteAfterCancel, externalPartFile>>

BeginProbe ==
    /\ appState = "running"
    /\ roomState # "deleted"
    /\ probingSlots < 2
    /\ ~cancelRequested
    /\ probingSlots' = probingSlots + 1
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, partFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk, startingSlots,
        cancelRequested, wroteAfterCancel, externalPartFile>>

FinishProbeOffline ==
    /\ appState \in {"running", "exiting"}
    /\ probingSlots > 0
    /\ probingSlots' = probingSlots - 1
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, partFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk, startingSlots,
        cancelRequested, wroteAfterCancel, externalPartFile>>

BeginResolveForCapture ==
    /\ appState = "running"
    /\ roomState \in {"idle", "monitoring"}
    /\ probingSlots > 0
    /\ (startingSlots + writers) < 1
    /\ generation < MaxGen
    /\ ~cancelRequested
    /\ ~diskLow
    /\ rawFile = "none"
    /\ finalFile = "none"
    /\ roomState' = "starting"
    /\ generation' = generation + 1
    /\ probingSlots' = probingSlots - 1
    /\ startingSlots' = startingSlots + 1
    /\ UNCHANGED <<appState, writers, rawFile, partFile, finalFile, assetStatus,
        remuxActive, userOpActive, refCount, diskLow, hadCapturedData,
        startedUnderLowDisk, cancelRequested, wroteAfterCancel, externalPartFile>>

CancelDuringStart ==
    /\ appState = "running"
    /\ roomState = "starting"
    /\ startingSlots > 0
    /\ ~cancelRequested
    /\ cancelRequested' = TRUE
    /\ roomState' = "stopping"
    /\ UNCHANGED <<appState, generation, writers, rawFile, partFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk, probingSlots, startingSlots,
        wroteAfterCancel, externalPartFile>>

SpawnWriter ==
    /\ appState = "running"
    /\ roomState = "starting"
    /\ startingSlots > 0
    /\ ~cancelRequested
    /\ writers = 0
    /\ ~diskLow
    /\ roomState' = "recording"
    /\ startingSlots' = startingSlots - 1
    /\ writers' = 1
    /\ rawFile' = "writing"
    /\ assetStatus' = "writing"
    /\ refCount' = 1
    /\ UNCHANGED <<appState, generation, partFile, finalFile, remuxActive,
        userOpActive, diskLow, hadCapturedData, startedUnderLowDisk,
        probingSlots, cancelRequested, wroteAfterCancel, externalPartFile>>

AbortStartingBeforeSpawn ==
    /\ appState \in {"running", "exiting"}
    /\ roomState \in {"starting", "stopping"}
    /\ startingSlots > 0
    /\ writers = 0
    /\ startingSlots' = startingSlots - 1
    /\ cancelRequested' = FALSE
    /\ roomState' = IF appState = "exiting" THEN "idle" ELSE "monitoring"
    /\ UNCHANGED <<appState, generation, writers, rawFile, partFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk, probingSlots, wroteAfterCancel, externalPartFile>>

FinishCapture ==
    /\ appState \in {"running", "exiting"}
    /\ roomState \in {"recording", "stopping"}
    /\ writers = 1
    /\ rawFile = "writing"
    /\ writers' = 0
    /\ rawFile' = "closed"
    /\ assetStatus' = "ready"
    /\ refCount' = 0
    /\ hadCapturedData' = TRUE
    /\ cancelRequested' = FALSE
    /\ roomState' = IF appState = "exiting" THEN "idle" ELSE "monitoring"
    /\ UNCHANGED <<appState, generation, partFile, finalFile, remuxActive,
        userOpActive, diskLow, startedUnderLowDisk, probingSlots, startingSlots,
        wroteAfterCancel, externalPartFile>>

FinishCaptureIndexSaveFail ==
    /\ appState \in {"running", "exiting"}
    /\ roomState \in {"recording", "stopping"}
    /\ writers = 1
    /\ rawFile = "writing"
    /\ writers' = 0
    /\ rawFile' = "closed"
    /\ assetStatus' = "none"
    /\ refCount' = 0
    /\ hadCapturedData' = TRUE
    /\ cancelRequested' = FALSE
    /\ roomState' = IF appState = "exiting" THEN "idle" ELSE "error"
    /\ UNCHANGED <<appState, generation, partFile, finalFile, remuxActive,
        userOpActive, diskLow, startedUnderLowDisk, probingSlots, startingSlots,
        wroteAfterCancel, externalPartFile>>

RequestGracefulStop ==
    /\ appState = "running"
    /\ roomState = "recording"
    /\ writers = 1
    /\ roomState' = "stopping"
    /\ UNCHANGED <<appState, generation, writers, rawFile, partFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk, probingSlots, startingSlots,
        cancelRequested, wroteAfterCancel, externalPartFile>>

BeginRemux ==
    /\ appState = "running"
    /\ assetStatus = "ready"
    /\ rawFile = "closed"
    /\ finalFile = "none"
    /\ ~remuxActive
    /\ refCount = 0
    /\ ~diskLow
    /\ remuxActive' = TRUE
    /\ refCount' = 1
    /\ assetStatus' = "processing"
    /\ partFile' = "writing"
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, finalFile,
        userOpActive, diskLow, hadCapturedData, startedUnderLowDisk,
        probingSlots, startingSlots, cancelRequested, wroteAfterCancel, externalPartFile>>

VerifyPart ==
    /\ appState = "running"
    /\ remuxActive
    /\ partFile = "writing"
    /\ partFile' = "verified"
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk, probingSlots, startingSlots,
        cancelRequested, wroteAfterCancel, externalPartFile>>

AtomicPublishMp4 ==
    /\ appState = "running"
    /\ remuxActive
    /\ partFile = "verified"
    /\ partFile' = "none"
    /\ finalFile' = "ready"
    /\ assetStatus' = "ready"
    /\ remuxActive' = FALSE
    /\ refCount' = 0
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, userOpActive,
        diskLow, hadCapturedData, startedUnderLowDisk, probingSlots, startingSlots,
        cancelRequested, wroteAfterCancel, externalPartFile>>

DeleteRawAfterPublish ==
    /\ appState = "running"
    /\ ~remuxActive
    /\ ~userOpActive
    /\ refCount = 0
    /\ finalFile = "ready"
    /\ rawFile = "closed"
    /\ rawFile' = "deleted"
    /\ UNCHANGED <<appState, roomState, generation, writers, partFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk, probingSlots, startingSlots,
        cancelRequested, wroteAfterCancel, externalPartFile>>

RemuxFailRollback ==
    /\ appState \in {"running", "exiting"}
    /\ remuxActive
    /\ partFile \in {"writing", "verified"}
    /\ partFile' = "none"
    /\ remuxActive' = FALSE
    /\ refCount' = 0
    /\ assetStatus' = "ready"
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, finalFile,
        userOpActive, diskLow, hadCapturedData, startedUnderLowDisk,
        probingSlots, startingSlots, cancelRequested, wroteAfterCancel, externalPartFile>>

BeginUserClip ==
    /\ appState = "running"
    /\ assetStatus = "ready"
    /\ ~remuxActive
    /\ ~userOpActive
    /\ refCount = 0
    /\ ~diskLow
    /\ userOpActive' = TRUE
    /\ refCount' = 1
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, partFile,
        finalFile, assetStatus, remuxActive, diskLow, hadCapturedData,
        startedUnderLowDisk, probingSlots, startingSlots, cancelRequested,
        wroteAfterCancel, externalPartFile>>

FinishUserClip ==
    /\ appState \in {"running", "exiting"}
    /\ userOpActive
    /\ userOpActive' = FALSE
    /\ refCount' = 0
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, partFile,
        finalFile, assetStatus, remuxActive, diskLow, hadCapturedData,
        startedUnderLowDisk, probingSlots, startingSlots, cancelRequested,
        wroteAfterCancel, externalPartFile>>

UserDeleteAsset ==
    /\ appState = "running"
    /\ assetStatus = "ready"
    /\ writers = 0
    /\ ~remuxActive
    /\ ~userOpActive
    /\ refCount = 0
    /\ assetStatus' = "deleted"
    /\ rawFile' = IF rawFile = "closed" THEN "deleted" ELSE rawFile
    /\ finalFile' = IF finalFile = "ready" THEN "deleted" ELSE finalFile
    /\ UNCHANGED <<appState, roomState, generation, writers, partFile, remuxActive,
        userOpActive, refCount, diskLow, hadCapturedData,
        startedUnderLowDisk, probingSlots, startingSlots, cancelRequested,
        wroteAfterCancel, externalPartFile>>

UserDeleteRoom ==
    /\ appState = "running"
    /\ roomState \in {"idle", "monitoring", "error"}
    /\ startingSlots = 0
    /\ writers = 0
    /\ roomState' = "deleted"
    /\ UNCHANGED <<appState, generation, writers, rawFile, partFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk, probingSlots, startingSlots,
        cancelRequested, wroteAfterCancel, externalPartFile>>

DiskBecomesLow ==
    /\ appState = "running"
    /\ ~diskLow
    /\ diskLow' = TRUE
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, partFile,
        finalFile, assetStatus, remuxActive, userOpActive, refCount,
        hadCapturedData, startedUnderLowDisk, probingSlots, startingSlots,
        cancelRequested, wroteAfterCancel, externalPartFile>>

DiskRecovers ==
    /\ appState = "running"
    /\ diskLow
    /\ diskLow' = FALSE
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, partFile,
        finalFile, assetStatus, remuxActive, userOpActive, refCount,
        hadCapturedData, startedUnderLowDisk, probingSlots, startingSlots,
        cancelRequested, wroteAfterCancel, externalPartFile>>

DiskGuardStopActive ==
    /\ appState = "running"
    /\ diskLow
    /\ roomState = "recording"
    /\ writers = 1
    /\ roomState' = "stopping"
    /\ UNCHANGED <<appState, generation, writers, rawFile, partFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk, probingSlots, startingSlots,
        cancelRequested, wroteAfterCancel, externalPartFile>>

BeginAppExit ==
    /\ appState = "running"
    /\ appState' = "exiting"
    /\ cancelRequested' = IF startingSlots > 0 THEN TRUE ELSE cancelRequested
    /\ roomState' = IF roomState \in {"starting", "recording"} THEN "stopping" ELSE roomState
    /\ UNCHANGED <<generation, writers, rawFile, partFile, finalFile, assetStatus,
        remuxActive, userOpActive, refCount, diskLow, hadCapturedData,
        startedUnderLowDisk, probingSlots, startingSlots, wroteAfterCancel, externalPartFile>>

CompleteAppExit ==
    /\ appState = "exiting"
    /\ probingSlots = 0
    /\ startingSlots = 0
    /\ writers = 0
    /\ ~remuxActive
    /\ ~userOpActive
    /\ partFile = "none"
    /\ appState' = "exited"
    /\ cancelRequested' = FALSE
    /\ roomState' = IF roomState = "deleted" THEN "deleted" ELSE "idle"
    /\ UNCHANGED <<generation, writers, rawFile, partFile, finalFile, assetStatus,
        remuxActive, userOpActive, refCount, diskLow, hadCapturedData,
        startedUnderLowDisk, probingSlots, startingSlots, wroteAfterCancel, externalPartFile>>

AppRestart ==
    /\ appState = "exited"
    /\ appState' = "running"
    /\ partFile' = "none"
    /\ UNCHANGED <<roomState, generation, writers, rawFile, finalFile, assetStatus,
        remuxActive, userOpActive, refCount, diskLow, hadCapturedData,
        startedUnderLowDisk, probingSlots, startingSlots, cancelRequested,
        wroteAfterCancel, externalPartFile>>

Next ==
    \/ StartMonitoring
    \/ BeginProbe
    \/ FinishProbeOffline
    \/ BeginResolveForCapture
    \/ CancelDuringStart
    \/ SpawnWriter
    \/ AbortStartingBeforeSpawn
    \/ FinishCapture
    \/ FinishCaptureIndexSaveFail
    \/ RequestGracefulStop
    \/ BeginRemux
    \/ VerifyPart
    \/ AtomicPublishMp4
    \/ DeleteRawAfterPublish
    \/ RemuxFailRollback
    \/ BeginUserClip
    \/ FinishUserClip
    \/ UserDeleteAsset
    \/ UserDeleteRoom
    \/ DiskBecomesLow
    \/ DiskRecovers
    \/ DiskGuardStopActive
    \/ BeginAppExit
    \/ CompleteAppExit
    \/ AppRestart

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
    (appState = "exited") => (writers = 0 /\ startingSlots = 0 /\ probingSlots = 0 /\ ~remuxActive /\ ~userOpActive /\ partFile = "none")

NoStuckActiveOnSaveFail ==
    (roomState = "error") => (writers = 0 /\ startingSlots = 0 /\ refCount = 0 /\ assetStatus # "writing")

====
