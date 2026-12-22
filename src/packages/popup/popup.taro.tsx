import React, {
  FunctionComponent,
  useState,
  useEffect,
  useRef,
  useMemo,
  useCallback,
} from 'react'
import Taro, { nextTick } from '@tarojs/taro'
import { createPortal } from 'react-dom'
import classNames from 'classnames'
import { Close } from '@nutui/icons-react-taro'
import { ScrollView, Text, View } from '@tarojs/components'
import type {
  ITouchEvent,
  CommonEvent,
  CommonEventFunction,
} from '@tarojs/components'
import ConfigurableCSSTransition from '@/utils/taro/ConfigurableCSSTransition'
import { useDuoLayout } from '@/hooks/taro/use-duo-layout'
import { resolveDuoMaskColor } from '@/utils/taro/duo-dialog-appearance'
import { getRectInMultiPlatformWithoutCache } from '@/utils/taro/get-rect'
import { defaultOverlayProps } from '@/packages/overlay/overlay.taro'
import Overlay from '@/packages/overlay/index.taro'
import { useLockScrollTaro } from '@/hooks/taro/use-lock-scoll'
import { TaroPopupProps } from '@/types'
import { pxTransform } from '@/utils/taro/px-transform'
import { useConfig } from '@/packages/configprovider/configprovider.taro'
import { getWindowInfo } from '@/utils/taro/get-system-info'
import { useUuid } from '@/hooks/use-uuid'
import { usePanelTransition } from '@/hooks/use-panel-transition'
import type { PopupPosition } from '@/types'
import {
  isPopupAtTop,
  usePopupGestureMode,
  usePopupGestures,
  bindPopupWeb,
  observePopupWeb,
  heightConstraint,
  percentageHeight,
  getPopupReleaseSpeed,
  isPopupRightSwipe,
  popupGestureSlop,
  popupScrollTolerance,
  settlePopupDrag,
  shouldClosePopupOnSwipe,
} from './utils'
import type { PopupGesturePanelProps, PopupTouchSample } from './utils'

const defaultProps: TaroPopupProps = {
  ...defaultOverlayProps,
  position: 'center',
  transition: '',
  overlayStyle: {},
  overlayClassName: '',
  closeable: false,
  closeIconPosition: 'top-right',
  closeIcon: 'close',
  destroyOnClose: false,
  portal: null,
  overlay: true,
  round: false,
  resizable: false,
  minHeight: '',
  onOpen: () => {},
  onClose: () => {},
  onOverlayClick: () => true,
  onCloseIconClick: () => true,
  onTouchStart: () => {},
  onTouchMove: () => {},
  onTouchEnd: () => {},
  overlayProps: {},
  animated: true,
  centerBase: 'safeArea',
  duoOverlayScope: 'window',
}

// 默认1000，参看variables
const _zIndex = 1100

type PopupPlatform = 'dynamic' | 'harmony' | 'mini' | 'h5'

const browser = {
  bind(id: string, handlers: Parameters<typeof bindPopupWeb>[1]) {
    const node = document.getElementById(id)
    if (node)
      return bindPopupWeb(
        node,
        handlers,
        '.nut-swiper-canmove-horizontal, taro-swiper-core, .taro-scroll-view__scroll-x'
      )
  },
  observe(id: string, measure: (height: number) => void) {
    const node = document.getElementById(id)
    if (node) return observePopupWeb(node, measure)
  },
}

const device = {
  read: readNativeViewport,
  ScrollPanel: ScrollGesturePanel,
  Resize: DynamicResize,
  scrollLayout: hasDynamicScrollLayout,
  // onLayout 与触摸坐标同单位，只有 SelectorQuery 的 vp 需要换算。
  layout: (measure: (height: number) => void) => ({
    onLayout: (event: { detail: { height: number } }) =>
      measure(event.detail.height),
  }),
}

// 构建时裁剪无关平台，未知构建目标仍按宿主选择。
const isH5Build = process.env.TARO_ENV === 'h5'
const isRNBuild = process.env.TARO_ENV === 'rn'
const isMiniBuild =
  process.env.TARO_ENV === 'mini' ||
  process.env.TARO_ENV === 'weapp' ||
  process.env.TARO_ENV === 'alipay' ||
  process.env.TARO_ENV === 'jd' ||
  process.env.TARO_ENV === 'swan' ||
  process.env.TARO_ENV === 'tt' ||
  process.env.TARO_ENV === 'qq' ||
  process.env.TARO_ENV === 'kwai' ||
  process.env.TARO_ENV === 'lark' ||
  process.env.TARO_ENV === 'xhs'
const isNativeBuild =
  process.env.TARO_ENV === 'dynamic' ||
  process.env.TARO_ENV === 'jdharmony_cpp' ||
  process.env.TARO_ENV === 'jdharmony' ||
  process.env.TARO_ENV === 'harmony' ||
  process.env.TARO_ENV === 'harmony-hybrid'
const unknownBuild = !isH5Build && !isRNBuild && !isMiniBuild && !isNativeBuild
const deviceAdapter = isNativeBuild || unknownBuild ? device : undefined
const webAdapter = isH5Build || unknownBuild ? browser : undefined

export function popupPlatform(): PopupPlatform | undefined {
  if (isH5Build) return 'h5'
  if (isRNBuild) return
  if (isMiniBuild) return 'mini'
  const env = Taro.getEnv().toLowerCase()
  if (env === 'dynamic') return 'dynamic'
  if (/^(harmony|harmonyhybrid|jdharmony)$/.test(env)) return 'harmony'
  if (unknownBuild) return fallbackPlatform(env)
}

function fallbackPlatform(env: string): PopupPlatform | undefined {
  if (env === 'h5' || env === 'web') return 'h5'
  if (/^(mini|weapp|alipay|jd|swan|tt|qq|kwai|lark|xhs)$/.test(env))
    return 'mini'
}

// H5 和小程序的状态栏不属于可用窗口。
function readWindow() {
  const { windowWidth, windowHeight } = getWindowInfo()
  return {
    width: windowWidth,
    height: windowHeight,
    ratio: 1,
    safeTop: 0,
    length: (px: number) => `${px}px`,
  }
}

function readNativeViewport() {
  // 原生宿主的手势坐标和布局 vp 通过 lengthScaleRatio 换算。
  const {
    windowWidth,
    windowHeight,
    safeArea,
    statusBarHeight,
    platform,
    lengthScaleRatio = 1,
  } = Taro.getSystemInfoSync() as ReturnType<typeof Taro.getSystemInfoSync> & {
    lengthScaleRatio?: number
  }
  const ratio =
    Number.isFinite(lengthScaleRatio) && lengthScaleRatio > 0
      ? lengthScaleRatio
      : 1
  const hasValidSafeArea = Boolean(safeArea && safeArea.bottom > safeArea.top)
  let safeTop = 0
  if (hasValidSafeArea) {
    safeTop = Math.max(0, Math.min(windowHeight, safeArea!.top))
  } else if (
    typeof statusBarHeight === 'number' &&
    Number.isFinite(statusBarHeight) &&
    statusBarHeight > 0
  ) {
    safeTop = Math.max(0, Math.min(windowHeight, statusBarHeight))
  }
  const safeRight =
    safeArea &&
    typeof safeArea.left === 'number' &&
    typeof safeArea.right === 'number' &&
    safeArea.right > safeArea.left &&
    typeof windowWidth === 'number' &&
    windowWidth > 0
      ? Math.max(0, Math.min(windowWidth, windowWidth - safeArea.right))
      : 0
  return {
    width: windowWidth,
    height: windowHeight,
    ratio,
    safeTop,
    safeBottom: hasValidSafeArea
      ? Math.max(0, windowHeight - safeArea!.bottom)
      : 0,
    safeRight,
    android: platform === 'android',
    length: (px: number) => `${px / ratio}vp`,
  }
}

function DynamicResize({
  onResize,
}: {
  onResize: (edge?: ReturnType<typeof readNativeViewport>) => void
}) {
  Taro.useResize?.(() => onResize(readNativeViewport()))
  // 切到自定义 top 时停止监听，重新启用时不能沿用上次窗口尺寸。
  useEffect(() => () => onResize(), [onResize])
  return null
}

// 百分比高度的正文只能占用标题下方的剩余空间。
function hasDynamicScrollLayout(
  children: React.ReactNode,
  height: React.CSSProperties['height'],
  position: PopupPosition
) {
  return (
    React.isValidElement<{ scrollY?: boolean }>(children) &&
    children.type === ScrollView &&
    children.props.scrollY &&
    height !== 'auto' &&
    (height != null || position !== 'top')
  )
}

function findScrollViews(body: HTMLElement | null) {
  if (!body) return
  let vertical: HTMLElement | undefined
  let horizontal: HTMLElement | undefined
  const stack = [body]
  while (stack.length) {
    const node = stack.pop()!
    if (/^scroll-?view$/i.test(node.tagName)) {
      const y = node.getAttribute('scrollY') || node.getAttribute('scroll-y')
      const x = node.getAttribute('scrollX') || node.getAttribute('scroll-x')
      if (!vertical && String(y) === 'true') vertical = node
      if (!horizontal && String(x) === 'true') horizontal = node
      if (vertical && horizontal) break
    }
    const children = node.childNodes ?? []
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i] as HTMLElement)
    }
  }
  return { vertical, horizontal }
}

// Dynamic 节点支持布尔属性。只对已经开启纵滚的列表调用，恢复时也写入布尔值。
function pauseVerticalScroll(node: HTMLElement) {
  const list = node as HTMLElement & {
    setAttribute(name: string, value: boolean): void
  }
  const key =
    String(list.getAttribute('scrollY')) === 'true' ? 'scrollY' : 'scroll-y'
  // Dynamic 节点不一定提供 classList，沿用业务节点的属性名和原有样式。
  const attr = list.getAttribute('className') != null ? 'className' : 'class'
  const original = list.getAttribute(attr) || ''
  list.setAttribute(attr, classNames('nut-popup-gesture-scroll', original))
  list.setAttribute(key, false)
  return () => {
    list.setAttribute(key, true)
    list.setAttribute(attr, original)
  }
}

const taroGesture = {
  time: (event: { timeStamp: number; mpEvent?: { timeStamp?: number } }) =>
    event.mpEvent?.timeStamp ?? event.timeStamp,
  height(value: React.CSSProperties['height'], full: number, ratio: number) {
    const vp =
      typeof value === 'string' && /^(\d+(?:\.\d+)?)vp$/.exec(value.trim())
    return vp ? Number(vp[1]) * ratio : heightConstraint(value, full)
  },
}

type TaroGesturePanelProps = PopupGesturePanelProps & {
  options: TaroPopupProps
  platform: PopupPlatform
  panelRef: React.MutableRefObject<any>
  onMaskClick: (event: ITouchEvent) => void
}

function ScrollGesturePanel(props: TaroGesturePanelProps) {
  const { options, visible, style, className, header, onClose } = props
  const harmony = props.platform === 'harmony'
  const {
    expandable = false,
    expandableBounce = true,
    expandableContentFullHeight,
    closeOnPullDown = false,
    closeOnSwipeRight,
    onReachTopChange,
    top,
    children,
  } = options
  const id = `nut-popup-scroll-${useUuid()}`
  const [viewport, setViewport] = useState(readNativeViewport)
  Taro.useResize(() => setViewport(readNativeViewport()))
  const { width, safeTop, ratio, length } = viewport
  const scale = width / 375
  const [scrollTop, setScrollTop] = useState(0)
  const { status, duration: ms } = usePanelTransition({
    in: visible,
    timeout: props.duration,
    mountOnEnter: true,
    nextFrame: nextTick,
    onEntered: options.afterShow,
    onExited: options.afterClose,
  })
  const open = visible && status === 'entered'
  const hidden = status !== 'entering' && status !== 'entered'

  // 初始高度由业务样式决定。可展开时外壳始终全屏，只有内部布局随滚动改变。
  const [{ base, full }, setSize] = useState({ base: 0, full: viewport.height })
  const [contentHeight, setContentHeight] = useState(0)
  const settled = useRef(0)
  const [atTop, setAtTop] = useState(false)
  const pull = useRef<PopupTouchSample[]>()
  const swipe = useRef<PopupTouchSample[]>()
  const [swipeOffset, setSwipeOffset] = useState<number>()
  // 禁止下拉关闭时，外层只预留从初始高度到全屏的行程。
  const lower = closeOnPullDown ? 0 : base
  const fixedContent = expandable && expandableContentFullHeight
  const height = fixedContent ? full : Math.max(base, contentHeight)

  useEffect(() => {
    if (!visible) return
    setSize({ base: 0, full: viewport.height })
    setContentHeight(0)
    setSwipeOffset(undefined)
    pull.current = undefined
    swipe.current = undefined
    let active = true
    nextTick(() => {
      if (!active) return
      const query = Taro.createSelectorQuery()
      // 宿主导航栏会占用窗口高度，按实际滚动视口计算面板行程。
      query.select(`#${id}`).boundingClientRect()
      query.select(`#${id}-panel`).boundingClientRect()
      query.exec(([surface, panel]) => {
        if (!active || !surface?.height || !panel?.height) return
        const full = surface.height * ratio
        // ScrollView 内百分比高度可能以滚动内容为基准。
        const height =
          percentageHeight(style.height, full) ?? panel.height * ratio
        const base = Math.min(full, height)
        settled.current = base
        setSize({ base, full })
        setAtTop(base >= full - popupScrollTolerance)
        setScrollTop(closeOnPullDown ? base : 0)
      })
    })
    return () => {
      active = false
    }
  }, [
    visible,
    id,
    viewport,
    ratio,
    className,
    closeOnPullDown,
    expandable,
    style.height,
    style.minHeight,
    style.maxHeight,
  ])

  // 回弹到原位置时，先让宿主收到松手位置，再下发相同的目标值。
  useEffect(() => {
    if (base && scrollTop !== settled.current - lower)
      nextTick(() => setScrollTop(settled.current - lower))
  }, [base, lower, scrollTop])

  const reached = open && base > 0 && expandable && atTop && !swipeOffset
  const notify = useRef(onReachTopChange)
  notify.current = onReachTopChange
  useEffect(() => {
    if (!reached) return
    notify.current?.(true)
    return () => notify.current?.(false)
  }, [reached])

  // 只消费外层事件。速度也按面板实际下移距离计算，正文滚过的距离不计入。
  function scroll(
    e: CommonEvent<{ scrollTop: number }>,
    phase: 'start' | 'move' | 'end' | 'stop'
  ) {
    if (
      !open ||
      !base ||
      swipeOffset != null ||
      (e.target?.id && e.target.id !== id)
    )
      return
    const offset = lower + e.detail.scrollTop
    // Android 正文松手后的惯性仍可能带动外层，只归位，不再判定关闭。
    if (phase === 'stop' && !harmony) {
      if (
        !pull.current &&
        Math.abs(offset - settled.current) > popupScrollTolerance
      )
        setScrollTop(e.detail.scrollTop)
      return
    }
    const point = {
      x: 0,
      y: settled.current - offset,
      time: taroGesture.time(e),
    }
    if (phase === 'start') {
      pull.current = [point]
      return
    }
    if (expandable) {
      if (!fixedContent)
        setContentHeight(Math.min(full, Math.max(base, offset)))
      setAtTop(offset >= full - popupScrollTolerance)
    }
    if (!pull.current) return
    if (phase === 'move') {
      if (closeOnPullDown) pull.current.push(point)
      return
    }

    let target = settlePopupDrag({
      base,
      full,
      offset,
      settled: settled.current,
      scale,
      expandable,
      expandableBounce,
      closeOnPullDown,
      pullSpeed: getPopupReleaseSpeed('pull', pull.current, point, scale),
    })
    pull.current = undefined
    if (target === 0) {
      if (!options.onCloseOnPullDown || options.onCloseOnPullDown() === true)
        return onClose()
      target = settled.current
    }
    settled.current = target
    setScrollTop(
      target - lower === scrollTop ? e.detail.scrollTop : target - lower
    )
  }

  function startTouch(e: ITouchEvent) {
    if (!open || !base || e.touches.length !== 1) return
    const { pageX: x, pageY: y } = e.touches[0]
    const time = taroGesture.time(e)
    // 鸿蒙的滚动容器可能只派发 scrollEnd，用按下标记这一笔手势。
    if (harmony) {
      pull.current = [{ x: 0, y: 0, time }]
    }
    swipe.current =
      closeOnSwipeRight && x < width / 2 ? [{ x, y, time }] : undefined
  }

  function moveSwipe(e: ITouchEvent) {
    const points = swipe.current
    if (!points) return
    const { pageX: x, pageY: y } = e.touches[0]
    const dx = x - points[0].x
    const dy = y - points[0].y
    const slop = popupGestureSlop * scale
    if (points.length === 1) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < slop) return
      if (!isPopupRightSwipe(dx, dy)) {
        swipe.current = undefined
        return
      }
      pull.current = undefined
    }
    points.push({ x, y, time: taroGesture.time(e) })
    setSwipeOffset(Math.min(settled.current, Math.max(0, dx - slop)))
  }

  function endSwipe(e: ITouchEvent) {
    const points = swipe.current
    swipe.current = undefined
    if (!points || points.length === 1) return
    const { pageX: x, pageY: y } = e.changedTouches[0]
    const distance = x - points[0].x - popupGestureSlop * scale
    if (
      shouldClosePopupOnSwipe(distance, settled.current, scale, points, {
        x,
        y,
        time: taroGesture.time(e),
      }) &&
      (!options.onCloseOnSwipeRight || options.onCloseOnSwipeRight() === true)
    )
      return onClose()
    setSwipeOffset(undefined)
  }

  if (
    !visible &&
    (status === 'unmounted' || (status === 'exited' && options.destroyOnClose))
  )
    return null
  const padding = safeTop + (expandable ? height : base) - full
  // 退场要移走整个滚动视口，留在屏内的空白区仍会拦截手势。
  const translateY = hidden ? full : (swipeOffset ?? 0)
  const maskClick = options.overlay ? props.onMaskClick : undefined
  return (
    <ScrollView
      id={id}
      {...{
        version: 'v2',
        passthroughMode: options.overlay ? undefined : 'blank-only',
        scrollInertia: false,
      }}
      scrollTop={status === 'exited' ? 0 : scrollTop}
      scrollY={swipeOffset == null && (expandable || closeOnPullDown)}
      scrollWithAnimation={open && ms > 0}
      bounces={false}
      showScrollbar={false}
      style={{
        position: 'fixed',
        left: 0,
        bottom: 0,
        width: '100%',
        height: '100%',
        zIndex: style.zIndex,
        display: !visible && status === 'exited' ? 'none' : 'flex',
        flexDirection: 'column',
        transform: `translateY(${length(translateY)})`,
        transition:
          swipeOffset != null && open ? 'none' : `transform ${ms}ms ease-out`,
      }}
      onDragStart={(e) => scroll(e, 'start')}
      onScroll={(e) => scroll(e, 'move')}
      onDragEnd={(e) => scroll(e, 'end')}
      onScrollEnd={
        harmony || viewport.android ? (e) => scroll(e, 'stop') : undefined
      }
    >
      <View
        style={{
          height: length(full - lower),
          flexShrink: 0,
          pointerEvents: maskClick ? 'auto' : 'none',
        }}
        onClick={maskClick}
      />
      <View
        id={`${id}-panel`}
        ref={props.panelRef}
        className={`${className} nut-popup-gesture-panel`}
        ariaRole="dialog"
        ariaLabel={props.ariaLabel}
        style={{
          ...style,
          position: 'relative',
          bottom: 'auto',
          flexShrink: 0,
          ...(base && { height: length(expandable ? full : base) }),
          ...(expandable && { maxHeight: length(full), paddingBottom: 0 }),
        }}
        onClick={options.onClick}
        onTouchStart={
          closeOnSwipeRight || harmony
            ? (e) => startTouch(e as ITouchEvent)
            : undefined
        }
        onTouchMove={
          closeOnSwipeRight ? (e) => moveSwipe(e as ITouchEvent) : undefined
        }
        onTouchEnd={
          closeOnSwipeRight ? (e) => endSwipe(e as ITouchEvent) : undefined
        }
        onTouchCancel={() => {
          swipe.current = undefined
          setSwipeOffset(undefined)
        }}
      >
        {top && (
          <View className="nut-popup-bottom-top" style={{ bottom: '100%' }}>
            {top}
          </View>
        )}
        <View
          style={{
            display: 'flex',
            flexDirection: 'column',
            boxSizing: 'border-box',
            ...(base && expandable
              ? {
                  height: length(height),
                  paddingBottom: length(viewport.safeBottom),
                }
              : { flex: '1 1 auto' }),
            ...(padding > 0 && { paddingTop: length(padding) }),
          }}
        >
          {header && <View className="nut-popup-gesture-header">{header}</View>}
          <View className="nut-popup-gesture-body">{children}</View>
        </View>
      </View>
    </ScrollView>
  )
}

function GesturePanel(props: TaroGesturePanelProps) {
  const {
    platform,
    panelRef,
    options,
    visible,
    header,
    className,
    ariaLabel,
    style,
  } = props
  const { children, top } = options
  const id = `nut-popup-gesture-${useUuid()}`
  const dynamic = deviceAdapter && platform === 'dynamic'
  const native = dynamic || platform === 'harmony' ? deviceAdapter : undefined
  const mini = isMiniBuild || (unknownBuild && platform === 'mini')
  const web = platform === 'h5' && webAdapter
  // 原生构建需完全移除 readWindow 对 getWindowInfo 的引用。
  const read = isNativeBuild ? readNativeViewport : (native?.read ?? readWindow)
  const [viewport, setViewport] = useState(read)
  Taro.useResize?.(() => setViewport(read()))
  const { ratio, height: full, safeTop, length } = viewport
  const scrollViews = useRef<ReturnType<typeof findScrollViews>>()
  const android = dynamic && 'android' in viewport && viewport.android
  const gesture = usePopupGestures(
    props,
    viewport,
    nextTick,
    taroGesture,
    android
      ? () => {
          const list = scrollViews.current?.vertical
          return list && pauseVerticalScroll(list)
        }
      : undefined
  )
  const {
    mounted,
    panel,
    accessory,
    measure,
    watch,
    panelHeight,
    start,
    move,
    end,
    cancel,
  } = gesture
  const handlers = useRef(gesture)
  handlers.current = gesture
  useEffect(() => {
    if (!visible) return
    setViewport(read())
    if (web) return web.bind(id, handlers)
  }, [visible, web, id, read])

  const auto = taroGesture.height(style.height, full, ratio) == null
  const content = auto && children
  const heading = auto && header
  useEffect(() => {
    if (!watch) return
    if (web) return web.observe(id, measure)
    // Dynamic 首帧的百分比布局尚未完成。尺寸明确时直接按窗口和样式求值。
    if (
      dynamic &&
      !auto &&
      !options.className &&
      typeof style.height === 'string' &&
      style.height.endsWith('%')
    ) {
      measure(0)
      return
    }
    let active = true
    nextTick(() => {
      if (!active) return
      const query = Taro.createSelectorQuery()
      query.select(`#${id}`).boundingClientRect()
      query.exec(([rect]) => {
        if (!active || !rect?.height) return
        measure(rect.height * ratio)
      })
    })
    return () => {
      active = false
    }
  }, [
    watch,
    web,
    id,
    ratio,
    full,
    dynamic,
    style.height,
    style.maxHeight,
    style.minHeight,
    className,
    auto,
    options.className,
    content,
    heading,
    measure,
  ])

  const padding = Math.max(0, safeTop + panelHeight - full)
  const pauseScroll = dynamic && !android && gesture.swiping
  const bodyRef = useRef<HTMLElement>(null)
  const scrollTop = useRef(0)
  const scrollLeft = useRef(0)
  const onScrollY = useCallback((event: Event) => {
    scrollTop.current = (event as CustomEvent).detail.scrollTop
  }, [])
  const onScrollX = useCallback((event: Event) => {
    scrollLeft.current = (event as CustomEvent).detail.scrollLeft
  }, [])

  const refreshScrollViews = useCallback(
    (touch = false) => {
      const previous = scrollViews.current
      const views = findScrollViews(bodyRef.current)
      scrollViews.current = views
      const { vertical, horizontal } = views ?? {}
      if (mini) {
        if (vertical !== previous?.vertical) {
          previous?.vertical?.removeEventListener('scroll', onScrollY)
          scrollTop.current = Number(vertical?.getAttribute('scrollTop') || 0)
          vertical?.addEventListener('scroll', onScrollY)
        }
        if (horizontal !== previous?.horizontal) {
          previous?.horizontal?.removeEventListener('scroll', onScrollX)
          scrollLeft.current = Number(
            horizontal?.getAttribute('scrollLeft') || 0
          )
          horizontal?.addEventListener('scroll', onScrollX)
        }
      } else if (touch) {
        scrollTop.current = vertical?.scrollTop ?? 0
        scrollLeft.current = horizontal?.scrollLeft ?? 0
      }
      return vertical
    },
    [mini, onScrollY, onScrollX]
  )

  useEffect(() => {
    const vertical = refreshScrollViews()
    if (pauseScroll && vertical) return pauseVerticalScroll(vertical)
  }, [refreshScrollViews, mounted, children, pauseScroll])

  useEffect(
    () => () => {
      if (!mini) return
      scrollViews.current?.vertical?.removeEventListener('scroll', onScrollY)
      scrollViews.current?.horizontal?.removeEventListener('scroll', onScrollX)
      scrollViews.current = undefined
    },
    [mini, onScrollY, onScrollX]
  )

  if (!mounted) return null
  const events: React.ComponentProps<typeof View> = {}
  let bodyStart: CommonEventFunction | undefined
  if (native || mini) {
    events.onTouchStart = (e) => start(e as ITouchEvent)
    events.onTouchMove = (e) => move(e as ITouchEvent)
    events.onTouchEnd = (e) => end(e as ITouchEvent)
    events.onTouchCancel = cancel

    bodyStart = (e) => {
      // 子组件可能独立挂载或替换列表，按下时重新查找，移动中不再遍历。
      refreshScrollViews(true)
      start(e as ITouchEvent, {
        up: false,
        down: scrollTop.current <= popupScrollTolerance,
        side: scrollLeft.current <= popupScrollTolerance,
      })
    }
  }
  return (
    <View
      id={id}
      ref={panelRef}
      ariaRole="dialog"
      ariaLabel={ariaLabel}
      className={`${className} nut-popup-gesture-panel`}
      style={{ ...panel, ...(padding > 0 && { paddingTop: length(padding) }) }}
      onClick={options.onClick}
      catchMove={mini && options.lockScroll}
      {...(dynamic && auto && watch && deviceAdapter.layout(measure))}
    >
      {top && (
        <View className="nut-popup-bottom-top" style={accessory} {...events}>
          {top}
        </View>
      )}
      {header && (
        <View className="nut-popup-gesture-header" {...events}>
          {header}
        </View>
      )}
      <View
        ref={native || mini ? bodyRef : undefined}
        className="nut-popup-gesture-body"
        {...events}
        onTouchStart={bodyStart}
      >
        {children}
      </View>
    </View>
  )
}

export const Popup: FunctionComponent<
  Partial<TaroPopupProps> &
    Omit<
      React.HTMLAttributes<HTMLDivElement>,
      'onClick' | 'title' | 'onTouchStart' | 'onTouchMove' | 'onTouchEnd'
    >
> = (props) => {
  const options = { ...defaultProps, ...props }
  const {
    children,
    visible,
    overlay,
    closeOnOverlayClick,
    overlayStyle,
    overlayClassName,
    zIndex,
    lockScroll,
    duration,
    closeable,
    closeIconPosition,
    closeIcon,
    left,
    title,
    top,
    description,
    style,
    transition,
    round,
    position,
    className,
    destroyOnClose,
    portal,
    centerBase,
    segment,
    duoOverlayScope,
    ariaLabel,
    resizable,
    minHeight,
    onOpen,
    onClose,
    onOverlayClick,
    onCloseIconClick,
    afterShow,
    afterClose,
    onClick,
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    closeAriaLabel,
    overlayProps,
    animated,
  } = options
  const adapter = popupPlatform()
  const native =
    deviceAdapter && (adapter === 'dynamic' || adapter === 'harmony')
  const { locale } = useConfig()
  const transitionDuration = animated ? Number(duration) : 0

  const [index, setIndex] = useState(zIndex || _zIndex)
  const [innerVisible, setInnerVisible] = useState(visible)
  const gesturePlatform = usePopupGestureMode(options, innerVisible)
    ? adapter
    : undefined

  const nodeRef = useLockScrollTaro(
    innerVisible && lockScroll
  ) as React.MutableRefObject<any>
  const topNodeRef = useRef<HTMLDivElement | null>(null)
  const rootRect = useRef<any>(null)
  const touchStartRef = useRef(0)
  const touchMoveDistanceRef = useRef(0)
  const heightRef = useRef(0)
  const defaultHeightRef = useRef(0)
  const isTouching = useRef(false)

  const classPrefix = 'nut-popup'

  const transitionName = transition || `${classPrefix}-slide-${position}`

  const overlayStyles = { ...overlayStyle, ...overlayProps?.style }

  const duoPopupKind =
    position === 'center' ||
    position === 'bottom' ||
    position === 'top' ||
    position === 'none'
      ? position
      : null
  const duoLayout = useDuoLayout(
    innerVisible && duoPopupKind != null,
    duoPopupKind ?? 'center',
    {
      overlayScope: duoOverlayScope,
      splitSide: (props as any).splitSide,
      segment,
      centerBase,
    },
    {
      // 仅在蒙层铺满整窗时屏蔽导航栏；base 蒙层只盖内容区
      enabled: !!overlay && duoOverlayScope !== 'base',
      color: resolveDuoMaskColor(
        (overlayStyle as any)?.backgroundColor,
        (props as any).theme
      ),
    }
  )

  const contentZIndex = (Number(index) || _zIndex) + 1
  const hasTitle = Boolean(title) || title === 0
  const hasHeader = Boolean(left || hasTitle || description)
  const edgePosition =
    position === 'top' || position === 'left' || position === 'right'
  const topInsetEdge = native && edgePosition && isPopupAtTop(style?.top)
  const [edge, setEdge] = useState<ReturnType<typeof readNativeViewport>>()
  // 退场时保留安全区，避免动画结束前跳到屏幕顶端。
  const inset =
    topInsetEdge && deviceAdapter ? (edge ?? deviceAdapter.read()) : null
  const edgeTop = inset?.safeTop ? inset.length(inset.safeTop) : undefined
  const edgeRight =
    topInsetEdge && position === 'right' && inset?.safeRight
      ? inset.length(inset.safeRight)
      : undefined

  // 独立关闭按钮绝对定位，不会为正文留出安全区。
  const bodyInset =
    edgeTop &&
    !hasHeader &&
    children != null &&
    style?.padding == null &&
    style?.paddingTop == null
      ? edgeTop
      : undefined
  const popStyles = useMemo(() => {
    return {
      ...(Number.isFinite(transitionDuration) &&
        transitionDuration >= 0 &&
        transitionDuration !== defaultOverlayProps.duration && {
          '--nutui-popup-animation-duration': `${transitionDuration}ms`,
        }),
      zIndex: contentZIndex,
      minHeight,
      ...(duoLayout.enabled ? duoLayout.contentStyle : {}),
      ...(bodyInset && { paddingTop: bodyInset }),
      ...style,
    }
  }, [
    transitionDuration,
    contentZIndex,
    minHeight,
    duoLayout.enabled,
    duoLayout.contentStyle,
    bodyInset,
    style,
  ])

  const isHalfOpenLandscape = duoLayout.enabled && duoLayout.hingeX !== null

  const isDuoActive =
    position === 'bottom' || position === 'top'
      ? duoLayout.enabled
      : isHalfOpenLandscape

  const popClassName = classNames(
    classPrefix,
    {
      [`${classPrefix}-round`]: round || position === 'bottom',
      [`${classPrefix}-${position}`]: true,
      [`${classPrefix}-body-inset`]:
        (isH5Build || (unknownBuild && adapter === 'h5')) &&
        position === 'top' &&
        !hasHeader &&
        isPopupAtTop(style?.top),
      [`${classPrefix}-center-full`]:
        position === 'center' && centerBase === 'full',
      [`${classPrefix}-center-segment-right`]:
        position === 'center' && segment === 'right',
      [`${classPrefix}-duo`]: isDuoActive,
      [`${classPrefix}-edge-inset`]: Boolean(topInsetEdge && edgeTop),
      [`${classPrefix}-edge-right-inset`]: Boolean(edgeRight),
    },
    className
  )

  const [popupHeight, setPopupHeight] = useState('')
  const [topBottom, setTopBottom] = useState('')

  const getPopupHeight = useCallback(async () => {
    const rect = await getRectInMultiPlatformWithoutCache(nodeRef.current)
    const height = nodeRef.current?.offsetHeight || rect?.height
    setTopBottom(pxTransform(height))
  }, [nodeRef])

  const notifiedOpen = useRef(false)
  // 只在受控 visible 切换时同步。业务回调变化不会重新打开已关闭的弹层。
  const close = useCallback(() => {
    if (innerVisible) {
      setInnerVisible(false)
      onClose?.()
    }
  }, [innerVisible, onClose])
  const syncVisibility = useRef<() => void>()
  syncVisibility.current = () => {
    if (!visible) {
      notifiedOpen.current = false
      close()
      return
    }
    if (!innerVisible) {
      // 当高度改变后，再次打开时，将高度置为初始高度
      if (
        position === 'bottom' &&
        resizable &&
        nodeRef.current &&
        heightRef.current
      ) {
        setPopupHeight(pxTransform(defaultHeightRef.current))
      }
      setInnerVisible(true)
      setIndex((prev) => prev + 1)
    }
    if (!gesturePlatform || !notifiedOpen.current) {
      notifiedOpen.current = true
      onOpen?.()
    }
  }
  useEffect(() => {
    syncVisibility.current?.()
  }, [visible])

  useEffect(() => {
    if (innerVisible && topNodeRef.current && nodeRef.current) {
      nextTick(() => {
        nextTick(() => {
          getPopupHeight()
        })
      })
    }
  }, [innerVisible, getPopupHeight, nodeRef])

  const handleOverlayClick = useCallback(
    (e: ITouchEvent) => {
      e.stopPropagation()
      if (closeOnOverlayClick && onOverlayClick(e)) {
        close()
      }
    },
    [closeOnOverlayClick, onOverlayClick, close]
  )

  const renderCloseIcon = useCallback(
    (standalone = false) => {
      if (!closeable) return null
      // Dynamic iOS 上曾出现 SVG 图标能点击却看不见的情况，Dynamic 和鸿蒙统一用文本叉号。
      const defaultIcon = native ? (
        <Text className={`${classPrefix}-title-dismiss`}>×</Text>
      ) : (
        <Close {...({ 'aria-hidden': true } as any)} />
      )
      const closeClasses = classNames(
        `${classPrefix}-title-right`,
        `${classPrefix}-title-right-${closeIconPosition}`
      )
      const closeStyle: React.CSSProperties = {}
      if (standalone && topInsetEdge) {
        if (edgeTop && closeIconPosition.startsWith('top-')) {
          closeStyle.marginTop = edgeTop
        }
        if (edgeRight && closeIconPosition.endsWith('-right')) {
          closeStyle.marginRight = edgeRight
        }
      }
      const hasCloseStyle = Object.keys(closeStyle).length > 0
      return (
        <View
          className={closeClasses}
          style={hasCloseStyle ? closeStyle : undefined}
          onClick={(event) => {
            if (onCloseIconClick(event)) close()
          }}
          ariaRole="button"
          ariaLabel={closeAriaLabel || locale.close}
        >
          {React.isValidElement(closeIcon) ? closeIcon : defaultIcon}
        </View>
      )
    },
    [
      closeable,
      closeIconPosition,
      native,
      topInsetEdge,
      edgeTop,
      edgeRight,
      onCloseIconClick,
      close,
      closeAriaLabel,
      locale.close,
      closeIcon,
    ]
  )

  const accessory = useMemo(() => {
    if (!top) return null
    return (
      <View
        className={`${classPrefix}-bottom-top`}
        ref={topNodeRef}
        style={{ bottom: topBottom }}
      >
        {top}
      </View>
    )
  }, [top, topBottom])

  const header = useMemo(() => {
    if (hasHeader) {
      const headerStyle: React.CSSProperties = {}
      if (topInsetEdge) {
        if (edgeTop) {
          headerStyle.marginTop = edgeTop
        }
        if (edgeRight) {
          headerStyle.marginRight = edgeRight
        }
      }
      const hasHeaderStyle = Object.keys(headerStyle).length > 0
      return (
        <View
          className={`${classPrefix}-title`}
          style={hasHeaderStyle ? headerStyle : undefined}
        >
          {(position === 'bottom' || position === 'right') && (
            <>
              {left && (
                <View className={`${classPrefix}-title-left`}>{left}</View>
              )}
              {(hasTitle || description) && (
                <View className={`${classPrefix}-title-wrapper`}>
                  {hasTitle && (
                    <View className={`${classPrefix}-title-title`}>
                      {title}
                    </View>
                  )}
                  {description && (
                    <View
                      className={`${classPrefix}-title-description ${hasTitle ? `${classPrefix}-title-description-gap` : ''}`}
                    >
                      {description}
                    </View>
                  )}
                </View>
              )}
            </>
          )}
          {renderCloseIcon()}
        </View>
      )
    }
    return renderCloseIcon(true)
  }, [
    left,
    title,
    hasTitle,
    hasHeader,
    description,
    position,
    topInsetEdge,
    edgeTop,
    edgeRight,
    renderCloseIcon,
  ])

  const handleTouchStart: CommonEventFunction = useCallback(
    async (event) => {
      if (position !== 'bottom' || !resizable || !nodeRef.current) return
      const e = event as ITouchEvent
      // 开始touch，记录下touch的pageY，用以判断是向上滑动还是向下滑动
      touchStartRef.current = e.touches[0].pageY
      // 标记开始滑动
      isTouching.current = true
      // 标记当前popup的高度
      const rect = await getRectInMultiPlatformWithoutCache(nodeRef.current)
      rootRect.current = rect
      heightRef.current =
        nodeRef.current?.offsetHeight || rootRect.current?.height || 0
      if (!defaultHeightRef.current)
        defaultHeightRef.current = heightRef.current
      onTouchStart?.(heightRef.current, e)
    },
    [position, resizable, onTouchStart, nodeRef]
  )

  const handleTouchMove: CommonEventFunction = useCallback(
    (event) => {
      if (
        position !== 'bottom' ||
        !resizable ||
        !nodeRef.current ||
        !rootRect.current
      )
        return

      const e = event as ITouchEvent
      e.stopPropagation()

      // 计算位移：move过程中，当前的pageY 与 start值比较
      touchMoveDistanceRef.current = e.touches[0].pageY - touchStartRef.current

      const handleMove = () => {
        const min =
          typeof minHeight === 'number'
            ? minHeight
            : parseInt(String(minHeight || 0), 10) || 0
        const currentHeight = Math.max(
          min,
          heightRef.current - touchMoveDistanceRef.current
        )
        setPopupHeight(pxTransform(currentHeight))
        if (touchMoveDistanceRef.current > 0 && isTouching.current) {
          // 向下滑动
          onTouchMove?.(currentHeight, e, 'down')
        } else {
          // 向上滑动
          onTouchMove?.(currentHeight, e, 'up')
        }
      }
      requestAnimationFrame(handleMove)
    },
    [position, resizable, minHeight, onTouchMove, nodeRef]
  )

  const handleTouchEnd: CommonEventFunction = useCallback(
    (event) => {
      if (
        position !== 'bottom' ||
        !resizable ||
        !nodeRef.current ||
        !rootRect.current
      )
        return
      const e = event as ITouchEvent
      isTouching.current = false
      const min =
        typeof minHeight === 'number'
          ? minHeight
          : parseInt(String(minHeight || 0), 10) || 0
      const currentHeight = Math.max(
        min,
        heightRef.current - touchMoveDistanceRef.current
      )
      onTouchEnd?.(currentHeight, e)
    },
    [position, resizable, minHeight, onTouchEnd, nodeRef]
  )

  const mask = overlay ? (
    <Overlay
      {...overlayProps}
      zIndex={index}
      style={{
        ...overlayStyles,
        ...(duoLayout.enabled && duoOverlayScope === 'base'
          ? duoLayout.baseMaskStyle
          : {}),
      }}
      className={overlayClassName}
      visible={innerVisible}
      closeOnOverlayClick={closeOnOverlayClick}
      lockScroll={lockScroll}
      duration={transitionDuration}
      onClick={handleOverlayClick}
    />
  ) : null

  const dialogLabel =
    ariaLabel || (typeof title === 'string' ? title : undefined)
  const renderPop = () => {
    if (gesturePlatform) {
      const Panel =
        native && options.gestureMode !== 'touch'
          ? deviceAdapter.ScrollPanel
          : GesturePanel
      return (
        <Panel
          platform={gesturePlatform}
          onMaskClick={handleOverlayClick}
          panelRef={nodeRef}
          options={options}
          ariaLabel={dialogLabel}
          visible={!!innerVisible}
          className={popClassName}
          style={popStyles}
          duration={transitionDuration}
          onClose={close}
          header={header}
        />
      )
    }

    const scrollLayout = Boolean(
      native &&
      edgePosition &&
      deviceAdapter?.scrollLayout(children, popStyles.height, position)
    )
    return (
      <ConfigurableCSSTransition
        nodeRef={nodeRef}
        classNames={transitionName}
        mountOnEnter
        unmountOnExit={destroyOnClose}
        timeout={transitionDuration}
        in={innerVisible}
        onEntered={afterShow}
        onExited={afterClose}
      >
        <View
          ref={nodeRef}
          style={{
            ...popStyles,
            ...(popupHeight ? { height: popupHeight } : {}),
          }}
          className={classNames(popClassName, {
            'nut-popup-scroll-layout': scrollLayout,
          })}
          onClick={onClick}
          catchMove={lockScroll}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchEnd}
          ariaRole="dialog"
          ariaLabel={dialogLabel}
        >
          {accessory}
          {header}
          {scrollLayout ? (
            <View className="nut-popup-scroll-body">{children}</View>
          ) : (
            children
          )}
        </View>
      </ConfigurableCSSTransition>
    )
  }

  const node = (
    <>
      {topInsetEdge && deviceAdapter && (
        <deviceAdapter.Resize onResize={setEdge} />
      )}
      {mask}
      {renderPop()}
    </>
  )
  if (!portal) return node
  const container = typeof portal === 'function' ? portal() : portal
  return createPortal(node, container || document.body)
}

Popup.displayName = 'NutPopup'
