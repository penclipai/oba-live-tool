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

StartMonitoring ==
    /\ appState = "running"
    /\ roomState = "idle"
    /\ roomState' = "monitoring"
    /\ UNCHANGED <<appState, generation, writers, rawFile, partFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk>>

BeginResolveForCapture ==
    /\ appState = "running"
    /\ roomState \in {"idle", "monitoring"}
    /\ writers = 0
    /\ ~diskLow
    /\ generation < MaxGen
    /\ rawFile = "none"
    /\ finalFile = "none"
    /\ roomState' = "starting"
    /\ generation' = generation + 1
    /\ UNCHANGED <<appState, writers, rawFile, partFile, finalFile, assetStatus,
        remuxActive, userOpActive, refCount, diskLow, hadCapturedData,
        startedUnderLowDisk>>

SpawnWriter ==
    /\ appState = "running"
    /\ roomState = "starting"
    /\ writers = 0
    /\ ~diskLow
    /\ roomState' = "recording"
    /\ writers' = 1
    /\ rawFile' = "writing"
    /\ assetStatus' = "writing"
    /\ refCount' = 1
    /\ UNCHANGED <<appState, generation, partFile, finalFile, remuxActive,
        userOpActive, diskLow, hadCapturedData, startedUnderLowDisk>>

AbortStartingBeforeSpawn ==
    /\ appState = "running"
    /\ roomState = "starting"
    /\ roomState' = "monitoring"
    /\ UNCHANGED <<appState, generation, writers, rawFile, partFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk>>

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
    /\ roomState' = IF appState = "exiting" THEN "idle" ELSE "monitoring"
    /\ UNCHANGED <<appState, generation, partFile, finalFile, remuxActive,
        userOpActive, diskLow, startedUnderLowDisk>>

RequestGracefulStop ==
    /\ appState = "running"
    /\ roomState = "recording"
    /\ writers = 1
    /\ roomState' = "stopping"
    /\ UNCHANGED <<appState, generation, writers, rawFile, partFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk>>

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
        userOpActive, diskLow, hadCapturedData, startedUnderLowDisk>>

VerifyPart ==
    /\ appState = "running"
    /\ remuxActive
    /\ partFile = "writing"
    /\ partFile' = "verified"
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk>>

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
        diskLow, hadCapturedData, startedUnderLowDisk>>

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
        hadCapturedData, startedUnderLowDisk>>

RemuxFailRollback ==
    /\ appState \in {"running", "exiting"}
    /\ remuxActive
    /\ partFile \in {"writing", "verified"}
    /\ partFile' = "none"
    /\ remuxActive' = FALSE
    /\ refCount' = 0
    /\ assetStatus' = "ready"
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, finalFile,
        userOpActive, diskLow, hadCapturedData, startedUnderLowDisk>>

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
        startedUnderLowDisk>>

FinishUserClip ==
    /\ appState \in {"running", "exiting"}
    /\ userOpActive
    /\ userOpActive' = FALSE
    /\ refCount' = 0
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, partFile,
        finalFile, assetStatus, remuxActive, diskLow, hadCapturedData,
        startedUnderLowDisk>>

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
        startedUnderLowDisk>>

UserDeleteRoom ==
    /\ appState = "running"
    /\ roomState \in {"idle", "monitoring"}
    /\ writers = 0
    /\ roomState' = "deleted"
    /\ UNCHANGED <<appState, generation, writers, rawFile, partFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk>>

DiskBecomesLow ==
    /\ appState = "running"
    /\ ~diskLow
    /\ diskLow' = TRUE
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, partFile,
        finalFile, assetStatus, remuxActive, userOpActive, refCount,
        hadCapturedData, startedUnderLowDisk>>

DiskRecovers ==
    /\ appState = "running"
    /\ diskLow
    /\ diskLow' = FALSE
    /\ UNCHANGED <<appState, roomState, generation, writers, rawFile, partFile,
        finalFile, assetStatus, remuxActive, userOpActive, refCount,
        hadCapturedData, startedUnderLowDisk>>

DiskGuardStopActive ==
    /\ appState = "running"
    /\ diskLow
    /\ roomState = "recording"
    /\ writers = 1
    /\ roomState' = "stopping"
    /\ UNCHANGED <<appState, generation, writers, rawFile, partFile, finalFile,
        assetStatus, remuxActive, userOpActive, refCount, diskLow,
        hadCapturedData, startedUnderLowDisk>>

BeginAppExit ==
    /\ appState = "running"
    /\ appState' = "exiting"
    /\ roomState' = IF roomState \in {"starting", "recording"} THEN "stopping" ELSE roomState
    /\ UNCHANGED <<generation, writers, rawFile, partFile, finalFile, assetStatus,
        remuxActive, userOpActive, refCount, diskLow, hadCapturedData,
        startedUnderLowDisk>>

CompleteAppExit ==
    /\ appState = "exiting"
    /\ writers = 0
    /\ ~remuxActive
    /\ ~userOpActive
    /\ partFile = "none"
    /\ appState' = "exited"
    /\ roomState' = IF roomState = "deleted" THEN "deleted" ELSE "idle"
    /\ UNCHANGED <<generation, writers, rawFile, partFile, finalFile, assetStatus,
        remuxActive, userOpActive, refCount, diskLow, hadCapturedData,
        startedUnderLowDisk>>

AppRestart ==
    /\ appState = "exited"
    /\ appState' = "running"
    /\ partFile' = "none"
    /\ UNCHANGED <<roomState, generation, writers, rawFile, finalFile, assetStatus,
        remuxActive, userOpActive, refCount, diskLow, hadCapturedData,
        startedUnderLowDisk>>

Next ==
    \/ StartMonitoring
    \/ BeginResolveForCapture
    \/ SpawnWriter
    \/ AbortStartingBeforeSpawn
    \/ FinishCapture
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
