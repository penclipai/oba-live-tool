import { setupAIChatIpcHandlers } from './aichat'
import { setupAppIpcHandlers } from './app'
import { setupAutoMessageIpcHandlers } from './autoMessage'
import { setupAutoPopUpIpcHandlers } from './autoPopUp'
import { setupBrowserIpcHandlers } from './browser'
import { setupAutoReplyIpcHandlers } from './commentListener'
import { setupLiveControlIpcHandlers } from './connection'
import { setupLanLibraryIpcHandlers } from './lanLibrary'
import { setupPinCommentIpcHandler } from './pinComment'
import { setupRecorderIpcHandlers } from './recorder'
import { setupRedPacketIpcHandlers } from './redPacket'
import { setupRelayIpcHandlers } from './relay'
import { setupUpdateIpcHandlers } from './update'

setupLiveControlIpcHandlers()
setupAIChatIpcHandlers()
setupAutoPopUpIpcHandlers()
setupAutoReplyIpcHandlers()
setupAutoMessageIpcHandlers()
setupBrowserIpcHandlers()
setupAppIpcHandlers()
setupUpdateIpcHandlers()
setupPinCommentIpcHandler()
setupRedPacketIpcHandlers()
setupRelayIpcHandlers()
setupRecorderIpcHandlers()
setupLanLibraryIpcHandlers()
