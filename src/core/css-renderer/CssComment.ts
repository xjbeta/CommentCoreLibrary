/**
 * Basic CSS Accelerated Comment Abstraction
 *
 * @author Jim Chen
 * @license MIT License
 * @description Comment abstraction based on CSS3 implementation
 * 
 * Uses CSS @keyframes animation for scrolling movement instead of
 * JS-driven transition updates. The animation is entirely GPU-composited
 * and driven by the browser's compositor, eliminating per-frame JS overhead.
 */
/// <reference path="../Comment.ts" />

class CssScrollComment extends ScrollComment {
  private _animEndBound:EventListener = null;
  private _finished:boolean = false;

  public init(recycle:IComment = null):void {
    super.init(recycle);
    this._toggleClass('css-optimize', true);
    this._finished = false;
    // 延迟到下一帧启动动画：init() 时 DOM 尚未挂载到 stage，
    // offsetWidth 为 0，会导致动画距离和初始位置计算错误。
    // rAF 回调执行时 DOM 已挂载（appendChild 在同一同步代码中完成）。
    var self = this;
    requestAnimationFrame(function () {
      if (self.dom && !self._finished) {
        // 清除 init 阶段缓存的错误尺寸
        self._width = null;
        self._height = null;
        // 基于正确尺寸重新设置初始位置
        self.x = self.parent.width;
        self._startCssAnimation();
      }
    });
  }

  /**
   * Current x position based on ttl. Used by space allocator for collision detection.
   */
  protected _calculateX():number {
    var width = (typeof this._width === 'undefined') ? 0 : this.width;
    var x = (this.ttl / this.dur) * (this.parent.width + width) - width;
    return (!this.absolute) ? (x / this.parent.width) : x;
  }

  get x():number {
    return this._calculateX();
  }

  set x(x:number) {
    this._x = x;
    // Only set left/right positioning. CSS animation handles transform.
    if (this.axis % 2 === 0) {
      this.dom.style.left = this._calculateX() + 'px';
    } else {
      this.dom.style.right = this._calculateX() + 'px';
    }
  }

  /**
   * Start a CSS @keyframes animation that handles the entire scrolling movement.
   * The animation is GPU-composited and runs independently of JS main thread.
   */
  private _startCssAnimation():void {
    var distance = this.axis % 2 === 0
      ? -(this.parent.width + this.width)
      : (this.parent.width + this.width);
    this.dom.style.setProperty('--ccl-scroll-distance', distance + 'px');
    // Clear any existing animation
    this.dom.style.animation = 'none';
    // Force style recalculation so the animation restarts from the beginning
    this.dom.offsetHeight;
    this.dom.style.animation = 'ccl-scroll ' + this.ttl + 'ms linear forwards';

    if (!this._animEndBound) {
      this._animEndBound = this._onAnimationEnd.bind(this);
    }
    this.dom.addEventListener('animationend', this._animEndBound);
  }

  /**
   * Called when the CSS animation completes.
   * Only handles the event if it's from our animation on our element.
   */
  private _onAnimationEnd(e:AnimationEvent):void {
    if (e.target === this.dom && e.animationName === 'ccl-scroll') {
      this._cleanupAnimation();
      this.finish();
    }
  }

  /**
   * Remove animation event listener and clear animation state.
   */
  private _cleanupAnimation():void {
    if (this._animEndBound && this.dom) {
      this.dom.removeEventListener('animationend', this._animEndBound);
    }
  }

  /**
   * CSS animation handles movement entirely. No JS per-frame update needed.
   */
  public update():void {
    // CSS animation drives movement, no-op
  }

  /**
   * Still decrement ttl for collision detection, but rely on animationend
   * for triggering finish(). The ttl check here is a safety net.
   */
  public time(time:number):void {
    this.ttl -= time;
    if (this.ttl < 0) {
      this.ttl = 0;
    }
    if (this.ttl <= 0) {
      this._cleanupAnimation();
      this.finish();
    }
  }

  /**
   * Pause the CSS animation (e.g., when video is paused).
   */
  public stop():void {
    if (this.dom) {
      this.dom.style.animationPlayState = 'paused';
    }
  }

  /**
   * Restart the animation from the beginning.
   */
  public invalidate():void {
    super.invalidate();
    this._finished = false;
    if (!this.dom) {
      return;
    }
    this._startCssAnimation();
  }

  /**
   * Guard against double-finish (from both animationend and time()).
   */
  public finish():void {
    if (this._finished) {
      return;
    }
    this._finished = true;
    this._cleanupAnimation();
    try {
      this.parent.finish(this);
    } catch (e) {
      // Do not leave a comment marked finished but still present in runline:
      // a later clear()/time() pass must be able to retry its cleanup.
      this._finished = false;
      console.error("CssScrollComment.finish failed", e);
    }
  }
}
