/*!
 * Comment Core Library CommentManager
 * @license MIT
 * @author Jim Chen
 *
 * Copyright (c) 2014 Jim Chen
 */
var CommentManager = (function() {
  var _defaultComparator = function (a,b) {
    if (a.stime > b.stime) {
      return 2;
    } else if (a.stime < b.stime) {
      return -2;
    } else {
      if (a.date > b.date) {
        return 1;
      } else if (a.date < b.date) {
        return -1;
      } else if (a.dbid != null && b.dbid != null) {
        if (a.dbid > b.dbid) {
          return 1;
        } else if (a.dbid < b.dbid) {
          return -1;
        }
        return 0;
      } else {
        return 0;
      }
    }
  };

  function CommentManager(stageObject){
    var __timer = 0;

    this._listeners = {};
    this._lastPosition = 0;
    // Accept new comments only while rendering. Toggled by stop()/start().
    this._accepting = true;
    // Track whether the video was paused by the user (vs hidden by setHidden)
    this._userPaused = false;
    // Track view visibility (set via setHidden)
    this._hidden = false;

    this.stage = stageObject;
    this.options = {
      global:{
        opacity:1,
        scale:1,
        className:"cmt"
      },
      scroll:{
        opacity:1,
        scale:1
      },
      limit: 0,
      seekTrigger: 2000
    };
    this.timeline = [];
    this.runline = [];
    this.position = 0;

    this.factory = null;
    this.filter = null;
    this.csa = {
      scroll: new CommentSpaceAllocator(0,0),
      top: new AnchorCommentSpaceAllocator(0,0),
      bottom: new AnchorCommentSpaceAllocator(0,0),
      reverse: new CommentSpaceAllocator(0,0),
      scrollbtm: new CommentSpaceAllocator(0,0)
    };

    /** DOM element pool for recycling */
    this._domPool = [];
    this._maxPoolSize = 50;

    /** Precompute the offset width **/
    this.width = this.stage.offsetWidth;
    this.height = this.stage.offsetHeight;
    this._startTimer = function () {
      if (__timer > 0) {
        return;
      }
      var lastTPos = performance.now();
      var cmMgr = this;
      function tick(now) {
        var elapsed = now - lastTPos;
        lastTPos = now;
        cmMgr.onTimerEvent(elapsed, cmMgr);
        __timer = requestAnimationFrame(tick);
      }
      __timer = requestAnimationFrame(tick);
    };
    this._stopTimer = function () {
      cancelAnimationFrame(__timer);
      __timer = 0;
    };
  }

  /** Public **/
  CommentManager.prototype.stop = function(){
    this._stopTimer();
    this._accepting = false;
    this._userPaused = true;
    // Send stop signal to all comments
    this.runline.forEach(function (c) { c.stop(); });
  };

  CommentManager.prototype.start = function(){
    this._userPaused = false;
    this._startTimer();
    this._accepting = true;
    // Resume on-screen comments paused by stop() / setHidden()
    this.runline.forEach(function (c) {
      if (c.dom && c.dom.style.animationPlayState === 'paused') {
        c.dom.style.animationPlayState = 'running';
      }
    });
  };

  /** Called by the host when the view becomes hidden (background) or visible (foreground). */
  CommentManager.prototype.setHidden = function (hidden) {
    this._hidden = hidden;
    if (hidden) {
      this._stopTimer();
      this._accepting = false;
      this.runline.forEach(function (c) { c.stop(); });
    } else {
      // Clear stale on-screen comments after returning to foreground:
      // - Always clear if video was playing (both live and VOD)
      // - Also clear in live mode even when paused (live stream has moved on)
      if (!this._userPaused || this.timeline.length === 0) {
        this.clear();
      }
      if (!this._userPaused) {
        this.start();
      }
    }
  };

  /** Returns whether the view is currently hidden (background). */
  CommentManager.prototype.isHidden = function () {
    return this._hidden;
  };

  CommentManager.prototype.seek = function(time){
    this.position = BinArray.bsearch(this.timeline, time, function(a,b){
      if (a < b.stime) {
        return -1
      } else if(a > b.stime) {
        return 1;
      } else {
        return 0;
      }
    });
  };

  CommentManager.prototype.validate = function(cmt){
    if (cmt == null) {
      return false;
    }
    return this.filter.doValidate(cmt);
  };

  CommentManager.prototype.load = function(a){
    this.timeline = a;
    this.timeline.sort(_defaultComparator);
    this.dispatchEvent("load");
  };

  CommentManager.prototype.insert = function(c){
    var index = BinArray.binsert(this.timeline, c, _defaultComparator);
    if (index <= this.position) {
      this.position++;
    }
    this.dispatchEvent("insert");
  };

  CommentManager.prototype.clear = function () {
    // Snapshot the runline before finishing anything. finish() normally
    // splices the comment out of runline, but a comment that is already
    // marked finished (CssComment.finish() early-returns in that case) would
    // never do so, and a `while (runline.length)` loop would then spin
    // forever and hang the whole WebContent process. Clearing first also
    // guarantees that re-entrant finish() calls cannot loop.
    var pending = this.runline.slice();
    this.runline.length = 0;
    for (var i = 0; i < pending.length; i++) {
      var cmt = pending[i];
      try {
        // Let the renderer run its cleanup even if it was marked finished by
        // an earlier, interrupted pass.
        if (cmt._finished) {
          cmt._finished = false;
        }
        cmt.finish();
      } catch (e) {
        // A detached DOM node or a stale space-allocator entry must not abort
        // the rest of the clear.
        console.error("CommentManager.clear: failed to finish comment", e);
      }
    }
    this.dispatchEvent("clear");
  };

  CommentManager.prototype.setBounds = function () {
    this.width = this.stage.offsetWidth;
    this.height= this.stage.offsetHeight;
    this.dispatchEvent("resize");
    for (var comAlloc in this.csa) {
      this.csa[comAlloc].setBounds(this.width,this.height);
    }
    // Update 3d perspective
    this.stage.style.perspective = this.width / Math.tan(55 * Math.PI/180) / 2 + "px";
    this.stage.style.webkitPerspective = this.width / Math.tan(55 * Math.PI/180) / 2 + "px";
  };

  /**
   * Set a region filter to block danmaku in specified viewport regions.
   *
   * @param {number|Object|Function|null} filter
   *
   * Number (percentage 0-100) — keep the top `filter`% visible, block the
   * bottom (100 - filter)%. This is the common case for reserving a subtitle
   * area at the bottom:
   *   setRegionFilter(80)   // keep top 80%, block bottom 20%
   *   setRegionFilter(100)  // keep everything (no blocking)
   *
   * Config object (percentages 0-100 to block):
   *   { bottom: 20 }          // block bottom 20% (keep top 80%)
   *   { top: 20 }             // block top 20% (keep bottom 80%)
   *   { top: 10, bottom: 20 } // block top 10% and bottom 20%
   *
   * Callback (full control) — return true to ALLOW, false to BLOCK:
   *   function(y, height, viewportHeight) { return (y + height) < viewportHeight * 0.8; }
   *
   * null / undefined / omitted — clear the filter.
   */
  CommentManager.prototype.setRegionFilter = function (filter) {
    var regionFilterFn;
    if (typeof filter === 'function') {
      regionFilterFn = filter;
    } else if (typeof filter === 'number') {
      // Percentage (0-100): keep the top `filter`% visible, block the bottom
      // (100 - filter)%. e.g. setRegionFilter(80) blocks the bottom 20%.
      var keepPct = Math.max(0, Math.min(100, filter)) / 100;
      regionFilterFn = function (y, height, vh) {
        // Allow only comments that fit entirely within the top keep band
        return (y + height) <= vh * keepPct;
      };
    } else if (filter && typeof filter === 'object') {
      // Advanced config: percentages (0-100) of top/bottom to block.
      var topPct = (filter.top || 0);
      var bottomPct = (filter.bottom || 0);
      regionFilterFn = function (y, height, vh) {
        var topBoundary = vh * (topPct / 100);
        var bottomBoundary = vh * (1 - bottomPct / 100);
        return y >= topBoundary && (y + height) <= bottomBoundary;
      };
    } else {
      // Clear filter (null / undefined / invalid)
      regionFilterFn = null;
    }
    for (var key in this.csa) {
      if (this.csa.hasOwnProperty(key)) {
        this.csa[key].setRegionFilter(regionFilterFn);
      }
    }
  };

  CommentManager.prototype.init = function (renderer) {
    this.setBounds();
    // Project targets macOS WKWebView only: always enable Safari GPU compositing
    this.stage.classList.add('safari-optimized');
    if (this.filter == null) {
      this.filter = new CommentFilter(); //Only create a filter if none exist
    }
    if (this.factory == null) {
      switch (renderer) {
        case 'legacy':
          this.factory = CommentFactory.defaultFactory();
          break;
        default:
        case 'css':
          this.factory = CommentFactory.defaultCssRenderFactory();
          break;
      }
    }
  };

  CommentManager.prototype.time = function (time) {
    time = time - 1;
    if (this.position >= this.timeline.length ||
      Math.abs(this._lastPosition - time) >= this.options.seekTrigger) {

      this.seek(time);
      this._lastPosition = time;
      if (this.timeline.length <= this.position) {
        return;
      }
    } else {
      this._lastPosition = time;
    }
    var batch = [];
    for (;this.position < this.timeline.length;this.position++) {
      if (this.timeline[this.position]['stime'] <= time) {
        if (this.options.limit > 0 &&
          this.runline.length + batch.length >= this.options.limit) {

          continue; // Skip comments but still move the position pointer
        } else if (this.validate(this.timeline[this.position])) {
          batch.push(this.timeline[this.position]);
        }
      } else {
        break;
      }
    }
    if (batch.length > 0) {
      this.send(batch);
    }
  };

  CommentManager.prototype.rescale = function () {
    // TODO: Implement rescaling
  };

  CommentManager.prototype._preprocess = function (data) {
    if (data.mode === 8) {
      // This comment is not managed by the comment manager
      console.log(data);
      if (this.scripting) {
        console.log(this.scripting.eval(data.code));
      }
      return null;
    }
    if (this.filter != null) {
      data = this.filter.doModify(data);
    }
    return data;
  }

  CommentManager.prototype._allocateSpace = function (cmt) {
    switch (cmt.mode) {
      default:
      case 1: { this.csa.scroll.add(cmt); } break;
      case 2: { this.csa.scrollbtm.add(cmt); } break;
      case 4: { this.csa.bottom.add(cmt); } break;
      case 5: { this.csa.top.add(cmt); } break;
      case 6: { this.csa.reverse.add(cmt); } break;
      case 7:
      case 17: {/* Do NOT manage these comments! */} break;
    }
  }

  CommentManager.prototype.send = function (data) {
    if (!Array.isArray(data)) {
      data = [ data ];
    }
    // Drop comments that arrive while paused/hidden to avoid a backlog burst.
    if (!this._accepting) {
      return;
    }
    // Validate all the comments
    data = data.map(
      this._preprocess.bind(this)).filter(function (item) {
        return item !== null;
      });
    if (data.length === 0) {
      return;
    }
    data.map((function (item) {
      // Try to recycle a DOM from the pool
      if (this._domPool.length > 0) {
        item['_recycleDom'] = this._domPool.pop();
      }
      // Create and insert the comments into the DOM
      return this.factory.create(this, item);
    }).bind(this)).map((function (cmt) {
      this._allocateSpace(cmt);
      return cmt;
    }).bind(this)).forEach((function (cmt) {
      // Lightweight discard for comments blocked by region filter (cindex === -3):
      // remove from DOM and return the pooled node, so hidden comments don't leak
      // and don't drain the DOM pool (which would undo the recycling optimization).
      if (cmt.cindex === -3) {
        this.stage.removeChild(cmt.dom);
        cmt.dom.style.cssText = '';
        cmt.dom.className = '';
        while (cmt.dom.firstChild) {
          cmt.dom.removeChild(cmt.dom.firstChild);
        }
        if (this._domPool.length < this._maxPoolSize) {
          this._domPool.push(cmt.dom);
        }
        this.dispatchEvent("blockComment", cmt);
        return;
      }
      // Always apply Safari/WKWebView GPU compositing class (macOS WKWebView only)
      cmt.dom.classList.add('safari-gpu');
      cmt.y = cmt.y;
      this.dispatchEvent("enterComment", cmt);
      this.runline.push(cmt);
    }).bind(this));
  };

  CommentManager.prototype.finish = function (cmt) {
    this.dispatchEvent("exitComment", cmt);
    // removeChild throws if the node was already detached (for example after
    // an overlay reload). Never let that abort the runline / allocator
    // cleanup, otherwise the comment is left in runline forever.
    if (cmt.dom && cmt.dom.parentNode === this.stage) {
      this.stage.removeChild(cmt.dom);
    }
    // Recycle DOM for reuse instead of discarding
    if (cmt.dom) {
      cmt.dom.style.cssText = '';
      cmt.dom.className = '';
      while (cmt.dom.firstChild) {
        cmt.dom.removeChild(cmt.dom.firstChild);
      }
      if (this._domPool.length < this._maxPoolSize) {
        this._domPool.push(cmt.dom);
      }
    }
    var index = this.runline.indexOf(cmt);
    if (index >= 0) {
      this.runline.splice(index, 1);
    }
    try {
      switch (cmt.mode) {
        default:
        case 1: {this.csa.scroll.remove(cmt);} break;
        case 2: {this.csa.scrollbtm.remove(cmt);} break;
        case 4: {this.csa.bottom.remove(cmt);} break;
        case 5: {this.csa.top.remove(cmt);} break;
        case 6: {this.csa.reverse.remove(cmt);} break;
        case 7: break;
      }
    } catch (e) {
      console.error("CommentManager.finish: failed to release comment space", e);
    }
  };

  /**
   * Teardown: stop timer, clear runline, unbind listeners, release DOM pool.
   * Safe to call multiple times.
   */
  CommentManager.prototype.destroy = function () {
    this.stop();
    this.clear();
    this._domPool = [];
    this.runline = [];
    this.timeline = [];
  };

  CommentManager.prototype.addEventListener = function (event, listener) {
    if (typeof this._listeners[event] !== "undefined") {
      this._listeners[event].push(listener);
    } else {
      this._listeners[event] = [listener];
    }
  };

  CommentManager.prototype.dispatchEvent = function (event, data) {
    if (typeof this._listeners[event] !== "undefined") {
      for (var i = 0; i < this._listeners[event].length; i++) {
        try {
          this._listeners[event][i](data);
        } catch (e) {
          console.error(e.stack);
        }
      }
    }
  };

  /** Static Functions **/
  CommentManager.prototype.onTimerEvent = function (timePassed,cmObj) {
    for (var i= 0;i < cmObj.runline.length; i++) {
      var cmt = cmObj.runline[i];
      cmt.time(timePassed);
    }
  };

  return CommentManager;
})();
