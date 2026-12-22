import { BasePopup } from './base'

export interface TaroPopupProps extends BasePopup {
  /** Dynamic 和鸿蒙底部弹层的手势实现，默认 scroll。 */
  gestureMode?: 'scroll' | 'touch'
  /** scroll 模式可展开时，始终按全屏高度布局内容，默认 false。 */
  expandableContentFullHeight?: boolean
  ariaLabel?: string
  overlayStyle: React.CSSProperties
  overlayClassName: string
  portal: any
}
